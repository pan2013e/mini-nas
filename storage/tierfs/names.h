// A bounded, advisory filter for a few active directories on an exclusively managed view.
// No persistent state, names, inode data, permission or file contents in bits.
#include "fold.h"
#include "name-query.h"
static int name_queries;
// Multiple clients often interleave creates in different directories.
// Never extend the lifetime on hit. Reuse the earliest-expiring slot.
#define HINT_SLOTS 4
struct name_hint {
    char path[PATH_MAX];
    uint64_t until;
    int usable;
    unsigned char bits[1<<18];
};
static struct name_hint hints[HINT_SLOTS];
static pthread_mutex_t hint_lock=PTHREAD_MUTEX_INITIALIZER;

static int hint_bits(struct name_hint *hint,const char *s,int insert){
    unsigned a=2166136261U,b=5381;
    const unsigned char *p=(const unsigned char *)s;
    int used=0;
    while(*p){
        int cp=hint_next(&p);
        if(cp<0)return -1;
        unsigned c=hint_key((unsigned)cp);
        if(!c)continue;
        used=1;
        a=(a^c)*16777619U;b=b*33+c;
    }
    if(!used&&!insert)return -1;
    for(int i=0;i<4;i++,a+=b|1){
        unsigned bit=a&((sizeof hint->bits)*8-1);
        unsigned char *slot=hint->bits+(bit>>3),mask=1U<<(bit&7);
        if(insert)*slot|=mask;
        else if(!(*slot&mask))return 0;
    }
    return 1;
}

// Under the namespace write lock, before publication. Accumulate every added
// regular basename, including failed attempts and aliases. Removing a name can
// only cause a false positive. A changed directory can replace a whole subtree.
static void hint_add(const char *p){
    if(!name_queries)return;
    // Insert into every live filter: two parent spellings may name the
    // same lower directory. Cross-directory hits just cost a fallback.
    const char *name=leaf(p);
    uint64_t now=tick();
    for(unsigned i=0;i<HINT_SLOTS;i++){
        struct name_hint *hint=&hints[i];
        if(hint->usable&&now<hint->until&&hint_bits(hint,name,1)<0)hint->usable=0;
    }
}
static void hint_reset(void){
    if(name_queries)for(unsigned i=0;i<HINT_SLOTS;i++)hints[i].until=0;
}

static int hint_scan(struct name_hint *hint,int fd){
    if(fd<0)return 1;
    int copy=dirfd_at(fd,".");
    if(copy<0)return 0;
    DIR *dir=fdopendir(copy);
    if(!dir){close(copy);return 0;}
    int ok=0;
    for(;;){
        errno=0;
        struct dirent *e=readdir(dir);
        if(!e){ok=!errno;break;}
        if(hint_bits(hint,e->d_name,1)<0)break;
    }
    if(closedir(dir))return 0;
    return ok;
}

// Confirm a spelling with the backing FS. Never use the folded hint
// projection to equate paths. A split directory must agree on both layers.
static int confirmed_alias(Dir *d,char *name,int file){
    if(!strcmp(name,".")||!strcmp(name,"..")||!strncasecmp(name,".tierfs-",8))return 0;
    char spelling[256]={0};
    for(int i=0;i<2;i++){
        int parent=d->branch[i];
        if(parent<0)continue;
        struct stat src;
        if(fstatat(parent,name,&src,AT_SYMLINK_NOFOLLOW)){
            if(errno==ENOENT)continue;
            return 0;
        }
        if(file ? (!S_ISREG(src.st_mode)||src.st_nlink!=1) : !S_ISDIR(src.st_mode))return 0;
        // Only skip work on a positive hint. The actual decision to
        // redirect still needs an enumerated, verified lower-layer entry.
        if(spelling_hit(i?cold:hot,name,&src))return 0;
        int fd=dirfd_at(parent,".");
        if(fd<0)return 0;
        DIR *scan=fdopendir(fd);
        if(!scan){close(fd);return 0;}
        int ok=0;
        struct dirent *ent;
        while((ent=readdir(scan))){
            if(ent->d_ino!=src.st_ino)continue;
            const char *n=ent->d_name;
            struct stat dst;
            if(!strcmp(n,name)||!strcmp(n,".")||!strcmp(n,"..")||
               !strncasecmp(n,".tierfs-",8)||strlen(n)>=sizeof spelling||
               (spelling[0]&&strcmp(n,spelling))||
               fstatat(parent,n,&dst,AT_SYMLINK_NOFOLLOW)||
               (file?!S_ISREG(dst.st_mode):!S_ISDIR(dst.st_mode))||dst.st_dev!=src.st_dev||dst.st_ino!=src.st_ino)
                break;
            memcpy(spelling,n,strlen(n)+1);ok=1;break;
        }
        closedir(scan);
        if(!ok)return 0;
    }
    if(!spelling[0])return 0;
    if(file)return TN_FILE_MATCH;
    memcpy(name,spelling,sizeof spelling);
    return TN_DIRECTORY_ALIAS;
}

// Separate, bounded-in-time advisory from hard write failures. Only an
// actual writable file handle can nominate its own backing inode.
#define UPLOAD_GRACE 86400
static pthread_mutex_t notice_lock=PTHREAD_MUTEX_INITIALIZER;
// Expire only the advisory records. Never expire an incomplete-* marker.
static void prune_notices(time_t now){
    int fd=dirfd_at(statefd,".");
    if(fd<0)return;
    DIR *list=fdopendir(fd);
    if(!list){close(fd);return;}
    struct dirent *entry;
    while((entry=readdir(list))){
        const char *s=entry->d_name;
        if(strncmp(s,"interrupted-0-",14)&&strncmp(s,"interrupted-1-",14))continue;
        if(!s[14]||s[14+strspn(s+14,"0123456789")])continue;
        struct stat st;
        pthread_mutex_lock(&notice_lock);
        if(!fstatat(fd,s,&st,AT_SYMLINK_NOFOLLOW)&&S_ISREG(st.st_mode)&&st.st_nlink==1&&
           difftime(now,st.st_mtime)>=7*UPLOAD_GRACE)unlinkat(fd,s,0);
        pthread_mutex_unlock(&notice_lock);
    }
    closedir(list);
}
static int upload_lost(struct fuse_file_info *fi){
    Handle *h=(Handle *)(uintptr_t)fi->fh;
    int access=fcntl(h->fd,F_GETFL);
    if (access<0||(access&O_ACCMODE)==O_RDONLY)return -EBADF;
    char item[80];
    snprintf(item,sizeof item,"interrupted-%d-%llu",h->layer==hot?0:1,
             (unsigned long long)h->ino);
    int fd=openat(statefd,item,O_WRONLY|O_NOFOLLOW|O_CREAT|O_NONBLOCK|O_CLOEXEC,0600);
    if(fd<0)return -errno;
    struct stat st;
    int rc=0;
    if(fstat(fd,&st)||!S_ISREG(st.st_mode)||st.st_nlink!=1||
       futimens(fd,NULL)||ftruncate(fd,0)||write_hint(fd,h))rc=-EIO;
    if(fsync(fd)||fsync(statefd))rc=-EIO;
    if(close(fd))rc=-EIO;
    return rc;
}

static int name_query(const char *p,int cmd,void *arg,struct fuse_file_info *fi,
                      unsigned flags,void *data){
    (void)arg;(void)p;
    if ((unsigned)cmd==TN_UPLOAD_LOST && name_queries && !flags && fi && fi->fh &&
        data && *(unsigned int *)data==1){
        LIVE();
        pthread_mutex_lock(&notice_lock);
        int rc=upload_lost(fi);
        pthread_mutex_unlock(&notice_lock);
        if(rc)COUNT(t_errors,1);
        return rc;
    }
    if(!name_queries||((unsigned)cmd!=TN_MISSING&&(unsigned)cmd!=TN_DIRECTORY&&(unsigned)cmd!=TN_FILE_ALIAS)||flags!=FUSE_IOCTL_DIR||
       !fi||!fi->fh||!data||!memchr(data,0,256)||!*(char*)data||strchr(data,'/'))
        return -ENOTTY;
    LIVE();
    Dir *d=(Dir*)(uintptr_t)fi->fh;
    int answer=0;
    pthread_mutex_lock(&d->lock);
    READ_LOCK();
    // Only a newly opened handle can prove the complete set of branches.
    if(!atomic_load(&blocked)&&d->rev==atomic_load(&epoch)&&strlen(d->name)<sizeof hints[0].path){
        if((unsigned)cmd!=TN_MISSING){
            answer=confirmed_alias(d,data,(unsigned)cmd==TN_FILE_ALIAS);
            goto done;
        }
        pthread_mutex_lock(&hint_lock);
        uint64_t now=tick();
        struct name_hint *hint=&hints[0];
        for(unsigned i=0;i<HINT_SLOTS;i++){
            if(now<hints[i].until&&!strcmp(hints[i].path,d->name)){
                hint=&hints[i];
                break;
            }
            if(hints[i].until<hint->until)hint=&hints[i];
        }
        if(now>=hint->until||strcmp(hint->path,d->name)){
            memset(hint->bits,0,sizeof hint->bits);
            hint->usable=hint_scan(hint,d->branch[0])&&hint_scan(hint,d->branch[1]);
            strcpy(hint->path,d->name);
            hint->until=tick()+2000000000ULL;
        }
        if(hint->usable&&!hint_bits(hint,data,0)&&!atomic_load(&blocked))answer=TN_ABSENT;
        pthread_mutex_unlock(&hint_lock);
    }
done:
    UNLOCK();
    pthread_mutex_unlock(&d->lock);
    return answer;
}
