// Paths below come from the kernel's FUSE namespace. Never follow a symlink
// while materialising a missing parent in another branch.
#include <limits.h>
#include <stdint.h>
#include <stdatomic.h>
#include <sys/xattr.h>
#include <sys/syscall.h>
#ifndef RENAME_NOREPLACE
#define RENAME_NOREPLACE (1u << 0)
#endif
#include <sys/types.h>

static unsigned long long low_bytes, resume_bytes;
static atomic_int bypass;

static pthread_rwlock_t namespace_lock=PTHREAD_RWLOCK_INITIALIZER;
static atomic_int blocked;
static const char *journal;
static const char *binding;

static int dirfd_at(int root,const char *name){
    return openat(root,name,O_RDONLY|O_DIRECTORY|O_CLOEXEC|O_NOFOLLOW);
}

static int valid_path(const char *p){
    if(!p || *p!='/' || !p[1] || strlen(p)>=PATH_MAX)return 0;
    while(*p){
        const char *s=++p;
        while(*p && *p!='/')p++;
        if(!strncasecmp(s,".tierfs-",8)||s==p || (p-s==1 && *s=='.') ||
           (p-s==2 && !strncmp(s,"..",2)))return 0;
    }
    return 1;
}

// Preserve SMB attributes on a new directory, but do not silently transfer
// ACLs or special mode bits we cannot reproduce safely.
static int mirror_meta(int src,int dst){
    struct stat info,created;
    if(fstat(src,&info)||fstat(dst,&created))return -errno;
    if(info.st_mode&07000)return -EOPNOTSUPP;
    if((created.st_uid!=info.st_uid||created.st_gid!=info.st_gid) &&
       fchown(dst,info.st_uid,info.st_gid))return -errno;
    // A parent default ACL may add entries not present on the source.
    if(multi){
        if(fremovexattr(dst,"system.posix_acl_access")&&errno!=ENODATA)return -errno;
        if(S_ISDIR(info.st_mode)&&fremovexattr(dst,"system.posix_acl_default")&&errno!=ENODATA)return -errno;
    }
    char keys[8192];
    ssize_t len=flistxattr(src,keys,sizeof(keys));
    if(len<0)return -errno;
    for(char *k=keys;k<keys+len;k+=strlen(k)+1){
        // OrbStack can expose host-managed attributes on both inodes.
        // Never set or remove them. Accept an existing nonempty byte match
        // only. A missing, unreadable, oversized or different value blocks
        // publication and leaves the original on its source layer.
        if(!strcmp(k,"com.apple.provenance")||!strcmp(k,"com.apple.macl")){
            unsigned char a[256],b[256];
            ssize_t n=fgetxattr(src,k,a,sizeof a);
            if(n<=0 || fgetxattr(dst,k,b,sizeof b)!=n || memcmp(a,b,n))return -EOPNOTSUPP;
            continue;
        }
        if(!(multi&&(!strcmp(k,"system.posix_acl_access")||!strcmp(k,"system.posix_acl_default"))) &&
           strncmp(k,"user.",5) && strcmp(k,"com.apple.ResourceFork") && strcmp(k,"com.apple.FinderInfo") &&
           strcmp(k,"com.apple.metadata:_kMDItemUserTags") &&
           strcmp(k,"com.apple.quarantine"))return -EOPNOTSUPP;
        ssize_t n=fgetxattr(src,k,NULL,0);
        if(n<0)return -errno;
        if(n>65536)return -E2BIG;
        void *v=malloc(n?n:1);
        if(!v)return -ENOMEM;
        int err=0;
        if(fgetxattr(src,k,v,n)!=n)err=-EIO;
        else if(fsetxattr(dst,k,v,n,0))err=-errno;
        free(v);
        if(err)return err;
    }
    if(fchmod(dst,info.st_mode&0777)||fsync(dst))return -errno;
    return 0;
}

static int mirror(int dst,int src,const char *part){
    int from=dirfd_at(src,part);
    if(from<0)return -errno;
    // On a case-insensitive lower filesystem an open may succeed with an
    // alias. Mirror the spelling reported by the source directory.
    char real[NAME_MAX+1];
    struct stat known,candidate;
    int probe=dirfd_at(src,".");
    DIR *listing=probe<0?NULL:fdopendir(probe);
    if(!listing||fstat(from,&known)){
        int e=errno;if(listing)closedir(listing);else if(probe>=0)close(probe);
        close(from);return -e;
    }
    int matched=0;struct dirent *item;
    while((item=readdir(listing))){
        if(!strcmp(item->d_name,".")||!strcmp(item->d_name,".."))continue;
        if(item->d_ino && item->d_ino!=known.st_ino)continue;
        if(!fstatat(src,item->d_name,&candidate,AT_SYMLINK_NOFOLLOW)&&
           candidate.st_dev==known.st_dev&&candidate.st_ino==known.st_ino){
            if(strlen(item->d_name)>NAME_MAX)break;
            strcpy(real,item->d_name);matched=1;break;
        }
    }
    closedir(listing);
    if(!matched){close(from);return -ESTALE;}
    part=real;
    int err=0;
    if(mkdirat(dst,part,0700))err=-errno;
    else {
        int to=dirfd_at(dst,part);
        if(to<0)err=-errno;
        else {
            err=mirror_meta(from,to);
            close(to);
        }
        if(err)unlinkat(dst,part,AT_REMOVEDIR);
        else if(fsync(dst))err=-errno;
    }
    close(from);
    return err;
}

// Opens the parent, optionally mirroring missing directories. Existing files
// stay on their original branch regardless of later threshold changes.
static int parent_fd(int root,const char *path,int materialize){
    if(!valid_path(path))return -EINVAL;
    char buf[PATH_MAX];
    strcpy(buf,path+1);
    char *last=strrchr(buf,'/');
    if(!last){int d=dup(root);return d<0?-errno:d;}
    *last=0;
    int d=dup(root),other=materialize?dup(root==hot?cold:hot):-1;
    if(d<0){if(other>=0)close(other);return -EMFILE;}
    char *save=NULL;
    for(char *k=strtok_r(buf,"/",&save);k;k=strtok_r(NULL,"/",&save)){
        int next=dirfd_at(d,k);
        int err=next<0?-errno:0;
        if(err==-ENOENT && other>=0){
            err=mirror(d,other,k);
            if(!err){next=dirfd_at(d,k);if(next<0)err=-errno;}
        }
        close(d);
        if(err){if(other>=0)close(other);return err;}
        d=next;
        if(other>=0){
            int o=dirfd_at(other,k);
            close(other);
            other=o;
        }
    }
    if(other>=0)close(other);
    return d;
}
static const char *leaf(const char *path){return strrchr(path,'/')+1;}
