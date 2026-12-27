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
static int bypass;
static pthread_mutex_t placement=PTHREAD_MUTEX_INITIALIZER;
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
        if(s==p || (p-s==1 && *s=='.') ||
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
    char keys[8192];
    ssize_t len=flistxattr(src,keys,sizeof(keys));
    if(len<0)return -errno;
    for(char *k=keys;k<keys+len;k+=strlen(k)+1){
        if(!strcmp(k,"com.apple.provenance"))continue; // assigned by macOS
        if(strncmp(k,"user.",5) && strcmp(k,"com.apple.FinderInfo") &&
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

static int policy_init(void){
    const char *s=getenv("MINI_LOW_BYTES");
    if(!s || !*s || strspn(s,"0123456789")!=strlen(s))return -EINVAL;
    errno=0;
    low_bytes=strtoull(s,NULL,10);
    if(errno || low_bytes>(1ULL<<60))return -EINVAL;
    unsigned long long margin=low_bytes/4;
    resume_bytes=low_bytes+(margin>(1ULL<<30)?(1ULL<<30):margin);
    return 0;
}

// Re-check the target identity at admission, including the interval between
// two host guard updates. The marker is outside the exported share.
static int cold_matches(void){
    const char *token=getenv("MINI_COLD_TOKEN");
    if(!token || !*token)return 1; // stand-alone filesystem fixtures only
    int fd=openat(cold,"../.mini-nas-volume",O_RDONLY|O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC);
    if(fd<0)return 0;
    char buf[34];
    struct stat s;
    int ok=fstat(fd,&s)==0 && S_ISREG(s.st_mode) && s.st_nlink==1;
    ssize_t n=ok?read(fd,buf,sizeof buf):0;
    close(fd);
    return (n==32 || (n==33 && buf[32]=='\n')) && strlen(token)==32 && !memcmp(buf,token,32);
}

static int select_target(struct statvfs *out){
    if(fstatvfs(hot,out))return -errno;
    unsigned long long free_bytes=out->f_bavail*(unsigned long long)out->f_frsize;
    if(!low_bytes)return hot;
    if(free_bytes<=low_bytes)bypass=1;
    else if(free_bytes>=resume_bytes)bypass=0;
    if(!bypass)return hot;
    if(!cold_matches())return -ESTALE;
    if(fstatvfs(cold,out))return -errno;
    return cold;
}

static int fresh_path(const char *p,mode_t mode,Info *i,int directory){
    if(!valid_path(p))return -EINVAL;
    struct statvfs space;
    int target=select_target(&space);
    if(target<0)return target;
    if(!space.f_bavail || (space.f_flag&ST_RDONLY))return -ENOSPC;
    struct stat st;
    if(!fstatat(target==hot?cold:hot,p+1,&st,AT_SYMLINK_NOFOLLOW))return -EEXIST;
    if(errno!=ENOENT)return -errno;
    int parent=parent_fd(target,p,1);
    if(parent<0)return parent;
    int rc=0;
    if(directory){
        if(mkdirat(parent,leaf(p),mode&0777))rc=-errno;
    }else{
        int file=openat(parent,leaf(p),O_CREAT|O_EXCL|O_NOFOLLOW|O_WRONLY|O_CLOEXEC,mode&0777);
        if(file<0)rc=-errno;
        else{
            // Let unionfs own the file handle so its normal flush/release
            // semantics and the mover's open-file checks continue to work.
            if(i){
                int orig=i->flags;
                i->flags&=~(O_EXCL|O_CREAT|O_TRUNC);
                rc=fuse_fs_open(lower,p,i);
                i->flags=orig;
                if(rc<0){
                    struct stat own,named;
                    if(!fstat(file,&own)&&!fstatat(parent,leaf(p),&named,AT_SYMLINK_NOFOLLOW)&&
                       own.st_dev==named.st_dev&&own.st_ino==named.st_ino&&own.st_size==0)
                        unlinkat(parent,leaf(p),0);
                }
            }
            close(file);
        }
    }
    close(parent);
    return rc;
}
static int place(const char *p,mode_t mode,Info *i,int directory){
    pthread_mutex_lock(&placement);
    int rc=fresh_path(p,mode,i,directory);
    pthread_mutex_unlock(&placement);
    return rc;
}
