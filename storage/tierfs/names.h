// A bounded, advisory filter for one directory on an exclusively managed view.
// No persistent state, names, inode data, permission or file contents in bits.
// A miss is meaningful only for simple ASCII directories. Even one non-ASCII
// entry requires the caller's own Unicode comparison rules.
#include "name-query.h"
static int name_queries;
static struct {
    char path[PATH_MAX];
    uint64_t until;
    int usable;
    unsigned char bits[1<<18];
} hints;
static pthread_mutex_t hint_lock=PTHREAD_MUTEX_INITIALIZER;

static int hint_bits(const char *s,int insert){
    unsigned a=2166136261U,b=5381;
    for(const unsigned char *p=(const unsigned char *)s;*p;p++){
        unsigned c=*p;
        if(c>=128)return -1;
        if(c>='a'&&c<='z')c-=32;
        a=(a^c)*16777619U;b=b*33+c;
    }
    for(int i=0;i<4;i++,a+=b|1){
        unsigned bit=a&((sizeof hints.bits)*8-1);
        unsigned char *slot=hints.bits+(bit>>3),mask=1U<<(bit&7);
        if(insert)*slot|=mask;
        else if(!(*slot&mask))return 0;
    }
    return 1;
}

// Under the namespace write lock, before publication. Accumulate every added
// regular basename, including failed attempts and aliases. Removing a name can
// only cause a false positive. A changed directory can replace a whole subtree.
static void hint_add(const char *p){
    if(name_queries&&hints.usable&&hint_bits(leaf(p),1)<0)hints.usable=0;
}
static void hint_reset(void){
    if(name_queries)hints.until=0;
}

static int hint_scan(int fd){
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
        if(hint_bits(e->d_name,1)<0)break;
    }
    if(closedir(dir))return 0;
    return ok;
}

static int name_query(const char *p,int cmd,void *arg,struct fuse_file_info *fi,
                      unsigned flags,void *data){
    (void)arg;(void)p;
    if(!name_queries||(unsigned)cmd!=TN_MISSING||flags!=FUSE_IOCTL_DIR||
       !fi||!fi->fh||!data||!memchr(data,0,256)||!*(char*)data||strchr(data,'/'))
        return -ENOTTY;
    LIVE();
    Dir *d=(Dir*)(uintptr_t)fi->fh;
    int answer=0;
    pthread_mutex_lock(&d->lock);
    READ_LOCK();
    // Only a newly opened handle can prove the complete set of branches.
    if(!atomic_load(&blocked)&&d->rev==atomic_load(&epoch)&&strlen(d->name)<sizeof hints.path){
        pthread_mutex_lock(&hint_lock);
        if(tick()>=hints.until||strcmp(hints.path,d->name)){
            memset(hints.bits,0,sizeof hints.bits);
            hints.usable=hint_scan(d->branch[0])&&hint_scan(d->branch[1]);
            strcpy(hints.path,d->name);
            hints.until=tick()+2000000000ULL;
        }
        if(hints.usable&&!hint_bits(data,0)&&!atomic_load(&blocked))answer=TN_ABSENT;
        pthread_mutex_unlock(&hint_lock);
    }
    UNLOCK();
    pthread_mutex_unlock(&d->lock);
    return answer;
}
