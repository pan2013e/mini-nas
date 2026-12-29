// Linux TierFS prototype. Only libfuse3 and the system C library at runtime.
#define _GNU_SOURCE
#define FUSE_USE_VERSION 31
#define MINI_REPLAY
#include <fuse3/fuse.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <stdint.h>
#include <stdatomic.h>
#include <unistd.h>
#include <errno.h>
#include <pthread.h>
#include <dirent.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <poll.h>
#include <time.h>
#include <signal.h>

static int meta_fd(const char *,struct fuse_file_info *,int);
static int meta_open(const char *,int);
static int companion(int,const char *,struct fuse_file_info *);
static int hot=-1,cold=-1,statefd=-1,latch=-1;
static int pages,multi,vector_read,vector_write,metadata;
static atomic_ulong attrs,lists;
#include "paths.h"
#include "fast.h"
#include "stats.h"
static int only;
static const char *host_lease;
#include "lease.h"
#include "record.h"
#include "intent.h"

static char *base[3], *mark[2], *control_path, *log_path;
static unsigned interval,settle=600,rate=64;
static int listenfd=-1, started;
static pthread_t worker,watcher;
static atomic_int quitting;
static struct fuse *session;
#define READ_LOCK() pthread_rwlock_rdlock(&namespace_lock)
#define WRITE_LOCK() pthread_rwlock_wrlock(&namespace_lock)
#define UNLOCK() pthread_rwlock_unlock(&namespace_lock)
#define NS(action,lock) do {heartbeat_check();lock();int rc=atomic_load(&blocked)?-EIO:(action);UNLOCK();return rc;}while(0)
#define RD(action) NS(action,READ_LOCK)
#define WR(action) do{heartbeat_check();WRITE_LOCK();int rc=atomic_load(&blocked)?-EIO:(action);invalidate();UNLOCK();return rc;}while(0)
#define LIVE() do{heartbeat_check();if(atomic_load(&blocked))return -EIO;}while(0)
#define SEAL() do{atomic_store(&blocked,1);revoke_lease();}while(0)

#include "accelerate.h"
static int equivalent(int fd,const char* path){
    struct stat a,b;
    return !fstat(fd,&a)&&!lstat(path,&b)&&S_ISDIR(b.st_mode)&&
           a.st_dev==b.st_dev&&a.st_ino==b.st_ino;
}
static int check_marker(int d,const char *expected){
    if(!expected)return 1;
    char buf[34];
    int fd=openat(d,"../.mini-nas-volume",O_RDONLY|O_NONBLOCK|O_NOFOLLOW|O_CLOEXEC);
    if(fd<0)return 0;
    struct stat s;
    int ok=!fstat(fd,&s)&&S_ISREG(s.st_mode)&&s.st_nlink==1;
    ssize_t n=ok?read(fd,buf,sizeof buf):-1;
    close(fd);
    return (n==32||(n==33&&buf[32]=='\n'))&&!memcmp(expected,buf,32);
}
static pthread_mutex_t lease_lock=PTHREAD_MUTEX_INITIALIZER;
static struct timespec last_stamp;
static uint64_t last_seen;
static int starting;
static int host_authorized(void){
    if(atomic_load(&blocked))return 0;
    if(host_lease){
        struct stat g;
        pthread_mutex_lock(&lease_lock);
        int valid=!lstat(host_lease,&g)&&S_ISREG(g.st_mode)&&g.st_uid==geteuid()&&g.st_nlink==1;
        uint64_t now=tick();
        if(valid&&(!last_seen||g.st_mtim.tv_sec!=last_stamp.tv_sec||g.st_mtim.tv_nsec!=last_stamp.tv_nsec)){
            last_stamp=g.st_mtim;last_seen=now;
        }
        if(valid&&starting&&g.st_size!=0)starting=0;
        int expired=!valid||now-last_seen>(starting?300000000000ULL:18000000000ULL);
        pthread_mutex_unlock(&lease_lock);
        if(expired){SEAL();return 0;}
    }
    return 1;
}
static int intact(void){
    if(!host_authorized())return 0;
    if(!equivalent(hot,base[0])||!equivalent(cold,base[1])||!equivalent(statefd,base[2])||
       !check_marker(hot,mark[0])||!check_marker(cold,mark[1])){
        SEAL();return 0;
    }
    return !host_lease || host_authorized();
}

static int where(struct statvfs *out){
    if(fstatvfs(hot,out))return -errno;
    uint64_t n=(uint64_t)out->f_bavail*out->f_frsize;
    if(low_bytes && n<=low_bytes)atomic_store(&bypass,1);
    else if(n>=resume_bytes)atomic_store(&bypass,0);
    if(!atomic_load(&bypass))return hot;
    if(!check_marker(cold,mark[1]))return -ESTALE;
    if(fstatvfs(cold,out))return -errno;
    return cold;
}
// Resolve all non-leaf components using no-follow directory descriptors.
// No exposed symlinks, devices, FIFOs, hard links, or reserved mover names.
static int inspect(int root,const char *p,struct stat *s){
    if(!strcmp(p,"/"))return fstat(root,s)?-errno:0;
    if(!valid_path(p))return -EACCES;
    int fd=root;
    if(strchr(p+1,'/')){
        int f=fast_fd(root,p,O_PATH,0);
        if(f>=0){
            int rc=fstat(f,s)?-errno:0;
            close(f);if(rc)return rc;
            return S_ISREG(s->st_mode)||S_ISDIR(s->st_mode)?0:-EACCES;
        }
        if(!fallback(f))return f;
        fd=parent_fd(root,p,0);
        if(fd<0)return fd;
    }
    int e=fstatat(fd,leaf(p),s,AT_SYMLINK_NOFOLLOW)?-errno:0;
    if(fd!=root)close(fd);
    if(e)return e;
    if(!(S_ISREG(s->st_mode)||S_ISDIR(s->st_mode)))return -EACCES;
    return 0;
}
static int resolve(const char *p,struct stat *s){
    int rc=inspect(hot,p,s);
    if(!rc)return hot;
    if(rc!=-ENOENT)return rc;
    rc=inspect(cold,p,s);
    return rc?rc:cold;
}
static int file_at(int root,const char *p,int flags,mode_t mode,int ensure){
    if(!strcmp(p,"/"))return dirfd_at(root,".");
    if(!valid_path(p))return -EACCES;
    if(!strchr(p+1,'/')){
        int f=openat(root,p+1,flags|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK,mode);
        return f<0?-errno:f;
    }
    int direct=fast_fd(root,p,flags,mode);
    if(direct>=0||(!fallback(direct)&&!(ensure&&direct==-ENOENT)))return direct;
    int parent=parent_fd(root,p,ensure);
    if(parent<0)return parent;
    int fd=openat(parent,leaf(p),flags|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK,mode);
    int e=fd<0?-errno:fd;
    close(parent);return e;
}

// Per-open references survive rename, and are removed only on release.
typedef struct handle {int fd,backing,layer; dev_t dev; ino_t ino; struct handle *next;} Handle;
static Handle *pins[257];
static pthread_mutex_t pinlock=PTHREAD_MUTEX_INITIALIZER;
#include "kernel-read.h"
static int busy(const struct stat *s){
    int result=0;
    pthread_mutex_lock(&pinlock);
    for(Handle *p=pins[s->st_ino%257];p;p=p->next)
        if(p->ino==s->st_ino&&p->dev==s->st_dev){result=1;break;}
    pthread_mutex_unlock(&pinlock);
    return result;
}
static int pin(int fd,struct fuse_file_info *fi,int layer){
    struct stat st;
    if(fstat(fd,&st)){int e=errno;close(fd);return -e;}
    if(!S_ISREG(st.st_mode)||st.st_nlink!=1){close(fd);return -EPERM;}
    Handle *h=calloc(1,sizeof *h);
    if(!h){close(fd);return -ENOMEM;}
    h->layer=layer;h->fd=fd;h->ino=st.st_ino;h->dev=st.st_dev;
    pthread_mutex_lock(&pinlock);
    Handle **head=&pins[h->ino%257];
    fi->direct_io=!pages;
    attach_read(h,&st,fi);
    h->next=*head;*head=h;
    pthread_mutex_unlock(&pinlock);
    COUNT(t_pins,1);fi->fh=(uintptr_t)h;
    // Never mix direct and cached writes on the same mount. No writeback.
    // Only retain pages across large read-only opens in an exclusive view.
    fi->keep_cache=pages&&st.st_size>=(1<<20)&&(fi->flags&O_ACCMODE)==O_RDONLY&&!(fi->flags&O_TRUNC);
    return 0;
}
static int raw(struct fuse_file_info *fi){return ((Handle*)(uintptr_t)fi->fh)->fd;}
static int release_cb(const char *path,struct fuse_file_info *fi){
    (void)path;
    Handle *h=(Handle*)(uintptr_t)fi->fh;
    pthread_mutex_lock(&pinlock);
    Handle **cur=&pins[h->ino%257];
    while(*cur&&*cur!=h)cur=&(*cur)->next;
    if(*cur)*cur=h->next;
    COUNT(t_pins,-1);detach_read(h);
    pthread_mutex_unlock(&pinlock);
    int e=close(h->fd)?-errno:0;free(h);return e;
}
#include "spelling.h"
static int lookup(const char *p,struct stat *s,struct fuse_file_info *fi){
    if(fi&&fi->fh){
        int fd;memcpy(&fd,(void*)(uintptr_t)fi->fh,sizeof fd);
        return fstat(fd,s)?-errno:0;
    }
    if(!p)return -EBADF;
    int r=resolve(p,s);
    if(r<0)return r;
    if(S_ISREG(s->st_mode)&&s->st_nlink!=1)return -EPERM;
    return exact_alias(r,p,s);
}
static int attr_cb(const char*p,struct stat*s,struct fuse_file_info*fi){COUNT(attrs,1);RD(lookup(p,s,fi));}
static int statfs_cb(const char*p,struct statvfs*s){
    (void)p;LIVE();int fd=where(s);return fd<0?fd:0;
}

#include "posix.h"
static unsigned path_depth(const char *p){
    unsigned n=0;
    for(;*p;p++)if(*p=='/')n++;
    return n;
}
// Only moves to a deeper parent need a subtree walk. Reject over-depth
// directories before changing either branch of the namespace.
static int depth_check(int parent,const char *name,unsigned depth){
    if(depth>64)return -ENAMETOOLONG;
    int fd=dirfd_at(parent,name);
    if(fd<0)return -errno;
    DIR *dir=fdopendir(fd);
    if(!dir){int e=errno;close(fd);return -e;}
    int rc=0;
    for(;;){
        errno=0;
        struct dirent *e=readdir(dir);
        if(!e){rc=-errno;break;}
        if(!strcmp(e->d_name,".")||!strcmp(e->d_name,".."))continue;
        struct stat st;
        if(fstatat(fd,e->d_name,&st,AT_SYMLINK_NOFOLLOW)){rc=-errno;break;}
        if(S_ISDIR(st.st_mode)&&(rc=depth_check(fd,e->d_name,depth+1)))break;
    }
    closedir(dir);return rc;
}
static void hint_add(const char *p);
static void hint_reset(void);
static int access_file(const char *p,mode_t mode,struct fuse_file_info *fi,int create,int dir){
    struct stat s;
    int d=resolve(p,&s);
    int fresh=(d==-ENOENT);
    int flags=fi?(fi->flags&~O_APPEND):0;
    if(dir&&path_depth(p)>64)return -ENAMETOOLONG;
    if(d>=0){
        if(create&&(dir||(flags&O_EXCL)))return -EEXIST;
        if(!S_ISREG(s.st_mode)||s.st_nlink!=1)return -EPERM;
        flags&=~(O_CREAT|O_EXCL);
    }else{
        if(!create||d!=-ENOENT)return d;
        if(dir)hint_reset();else hint_add(p);
        if(!intact())return -ESTALE;
        struct statvfs v;
        d=where(&v);
        if(d<0)return d;
        if(!v.f_bavail)return -ENOSPC;
        if(v.f_flag&ST_RDONLY)return -EROFS;
        // Collocate AppleDouble with the corresponding data file.
        const char *name=leaf(p);
        if(!dir&&!strncmp(name,"._",2)&&name[2]){
            char main[PATH_MAX];
            snprintf(main,sizeof main,"%.*s%s",(int)(name-p),p,name+2);
            int orig=resolve(main,&s);
            if(orig>=0)d=orig;
            else if(orig!=-ENOENT)return orig;
        }
        if(d==cold)COUNT(t_direct,1);
        flags|=O_CREAT|O_EXCL;
        if(multi){
            int f=create_as_caller(d,p,mode,flags,dir);
            return (dir||f<0)?f:pin(f,fi,d);
        }
    }
    if(dir){
        int parent=parent_fd(d,p,1);
        if(parent<0)return parent;
        int rc=mkdirat(parent,leaf(p),mode&0777)?-errno:0;
        if(!rc&&smb_case&&!fstatat(parent,leaf(p),&s,AT_SYMLINK_NOFOLLOW))
            remember_spelling(d,s.st_ino,leaf(p));
        close(parent);return rc;
    }
    int fd=file_at(d,p,flags,mode&0777,create);
    if(fd<0)return fd;
    int rc=pin(fd,fi,d);
    if(!rc&&fresh&&smb_case)remember_spelling(d,((Handle*)(uintptr_t)fi->fh)->ino,leaf(p));
    return rc;
}
static int open_known(const char*p,struct fuse_file_info *fi){
    fi->flags&=~O_APPEND;
    // Kernel already looked up the path. Preserve validation before truncation.
    if(fi->flags&(O_TRUNC|O_CREAT|O_EXCL))return access_file(p,0,fi,0,0);
    int layer=hot,fd=file_at(hot,p,fi->flags,0,0);
    if(fd==-ENOENT){layer=cold;fd=file_at(cold,p,fi->flags,0,0);}
    return fd<0?fd:pin(fd,fi,layer);
}
static int open_cb(const char*p,struct fuse_file_info *fi){RD(open_known(p,fi));}
static int create_cb(const char*p,mode_t m,struct fuse_file_info *fi){WR(access_file(p,m,fi,1,0));}
static int mkdir_cb(const char*p,mode_t m){WR(access_file(p,m,NULL,1,1));}

static int read_cb(const char*p,char*b,size_t n,off_t o,struct fuse_file_info *fi){
    (void)p; LIVE();COUNT(t_reads,1);ssize_t r=pread(raw(fi),b,n,o);
    if(r<0)COUNT(t_errors,1);
    return r<0?-errno:(int)r;
}
// Private recovery hint only. The path is never used to select a
// verification target or returned in dashboard/telemetry snapshots.
static int write_hint(int f,Handle *h){
    int layer=h->layer==hot?0:1;
    char proc[64],path[PATH_MAX];
    snprintf(proc,sizeof proc,"/proc/self/fd/%d",h->fd);
    ssize_t len=readlink(proc,path,sizeof path);
    size_t prefix=strlen(base[layer]);
    if(len>(ssize_t)prefix && len<(ssize_t)sizeof path &&
       !memcmp(path,base[layer],prefix) && path[prefix]=='/'){
        ssize_t n=len-(ssize_t)prefix;
        if(write(f,path+prefix,n)!=n)return -EIO;
    }
    return 0;
}
static void mark_incomplete(Handle *h){
    COUNT(t_errors,1);
    // The name is the durable blocking key. The relative path is a
    // private diagnostic hint only. Never use it to clear a record.
    int layer=h->layer==hot?0:1;
    char item[80];
    snprintf(item,sizeof item,"incomplete-%d-%llu",layer,(unsigned long long)h->ino);
    int f=openat(statefd,item,O_WRONLY|O_NOFOLLOW|O_CREAT|O_EXCL,0600);
    if(f>=0){
        if(write_hint(f,h))SEAL();
        if(fsync(f)||fsync(statefd))SEAL();
        close(f);
    }else if(errno!=EEXIST)SEAL();
}
static int checked(struct fuse_file_info *fi,ssize_t r,size_t n){
    COUNT(t_writes,1);if(r>0)COUNT(t_write_bytes,r);
    if(r<0||(size_t)r<n)mark_incomplete((Handle*)(uintptr_t)fi->fh);
    return (int)r;
}
// Writes through an already open handle bypass the namespace lock. Drain
// just the source stripe while a replacement is made durable. Reader locks
// here allow parallel writes, including writes to different file offsets.
static pthread_rwlock_t io_stripes[127]={
    [0 ... 126]=PTHREAD_RWLOCK_INITIALIZER
};
static pthread_rwlock_t *write_guard(struct fuse_file_info *fi){
    Handle *h=(Handle*)(uintptr_t)fi->fh;
    return &io_stripes[h->ino%127];
}
#include "buffers.h"
static int write_cb(const char*p,const char*b,size_t n,off_t o,struct fuse_file_info *fi){
    (void)p;LIVE();

    pthread_rwlock_t *guard=write_guard(fi);
    pthread_rwlock_rdlock(guard);
    ssize_t r=pwrite(raw(fi),b,n,o);
    int rc=checked(fi,r<0?-errno:r,n);
    pthread_rwlock_unlock(guard);
    return rc;
}
static int flush_cb(const char*p,struct fuse_file_info*fi){
    (void)p; int d=dup(raw(fi));if(d<0)return -errno;return close(d)?-errno:0;
}
static int fsync_cb(const char*p,int data,struct fuse_file_info*fi){
    (void)p;LIVE();
    pthread_rwlock_t *guard=write_guard(fi);
    pthread_rwlock_rdlock(guard);
    int rc=(data?fdatasync(raw(fi)):fsync(raw(fi)))?-errno:0;
#ifdef MINI_TEST_FAULTS
    if(!rc&&getenv("FAIL_FILE_SYNC"))rc=-EIO;
#endif
    if(rc)mark_incomplete((Handle*)(uintptr_t)fi->fh);
    pthread_rwlock_unlock(guard);
    return rc;
}
// One immutable snapshot per enumeration. Stable offsets work across
// repeated short readdir calls and concurrent creates or deletes.
typedef struct arena {struct arena *next;size_t used;char text[4080];} Arena;
typedef struct {char *name;unsigned char type,priority;} Entry;
typedef struct {atomic_uint refs; Arena *arena; Entry *names; size_t count,capacity,arena_bytes;} Listing;
static void drop_list(Listing*l){
    if(!l||atomic_fetch_sub(&l->refs,1)!=1)return;
    while(l->arena){Arena *a=l->arena;l->arena=a->next;free(a);}
    free(l->names);free(l);
}
static int by_name(const void*a,const void*b){
    const Entry *x=a,*y=b;
    int c=strcmp(x->name,y->name);
    return c?c:x->priority-y->priority;}
#include "merge.h"
static int read_names(int source,unsigned int layer,Listing*l){
    if(source<0)return 0;
    int fd=dirfd_at(source,".");
    if(fd<0)return -errno;
    DIR *dir=fdopendir(fd);
    if(!dir){int e=errno;close(fd);return -e;}
    int rc=0;struct dirent *item;
    while(1){
        errno=0;item=readdir(dir);
        if(!item){rc=-errno;break;}
        if(!strncasecmp(item->d_name,".tierfs-",8))continue;
        if(item->d_type!=DT_UNKNOWN&&item->d_type!=DT_REG&&item->d_type!=DT_DIR)continue;
        if(l->count==l->capacity){
            size_t next=l->capacity?l->capacity*2:64;
            if(next>1048576){rc=-EOVERFLOW;break;}
            Entry *mem=realloc(l->names,next*sizeof *mem);
            if(!mem){rc=-ENOMEM;break;}
            l->names=mem;l->capacity=next;
        }
        remember_spelling(layer?cold:hot,item->d_ino,item->d_name);
        size_t n=strlen(item->d_name)+1;
        if(n>sizeof l->arena->text){rc=-EOVERFLOW;break;}
        if(!l->arena||l->arena->used+n>sizeof l->arena->text){
            Arena *a=malloc(sizeof *a);
            if(!a){rc=-ENOMEM;break;}
            a->next=l->arena;a->used=0;l->arena=a;
            l->arena_bytes+=sizeof *a;
        }
        char *s=l->arena->text+l->arena->used;
        memcpy(s,item->d_name,n);l->arena->used+=n;
        l->names[l->count++]=(Entry){s,item->d_type,layer};
    }
    closedir(dir);
    return rc;
}
// Opening a directory pins its identities, never reads its children.
// Only offset zero can start a fresh enumeration on the same handle.
typedef struct {
    int fd; // first field also supports FD-based getattr
    int branch[2];
    int reused;
    char *name;
    uint64_t rev;
    pthread_mutex_t lock;
    Listing *view;
} Dir;
#include "names.h"
typedef struct {
    char name[PATH_MAX];
    uint64_t rev,until;
    Listing *view;
} Bucket;
#define BUCKETS 8
// One extra slot for wide directories, bounded by bytes rather than entries.
// Only names, types and branch order are shared. Neither stat nor ACL results
// are retained. Namespace changes invalidate the same epoch as small views.
static Bucket buckets[BUCKETS],wide;
static int recent_hit(Bucket *b,Dir *d,const char *p,uint64_t rev){
    if(!b->view||b->rev!=rev||b->until<=tick()||strcmp(p,b->name))return 0;
    d->reused=1;d->view=b->view;atomic_fetch_add(&d->view->refs,1);
    return 1;
}
static pthread_mutex_t recent_lock=PTHREAD_MUTEX_INITIALIZER;
static int list_open(const char*p,struct fuse_file_info*fi){
    int a=file_at(hot,p,O_DIRECTORY|O_RDONLY,0,0);
    if(a<0&&a!=-ENOENT)return a;
    int b=file_at(cold,p,O_DIRECTORY|O_RDONLY,0,0);
    if(b<0&&(a<0||b!=-ENOENT)){if(a>=0)close(a);return b;}
    Dir *d=calloc(1,sizeof *d);
    if(!d||pthread_mutex_init(&d->lock,NULL)){
        if(a>=0)close(a);
        if(b>=0)close(b);
        free(d);return -ENOMEM;
    }
    d->name=strdup(p);
    if(!d->name){
        pthread_mutex_destroy(&d->lock);free(d);
        if(a>=0)close(a);
        if(b>=0)close(b);
        return -ENOMEM;
    }
    d->fd=a>=0?a:b;d->branch[0]=a;d->branch[1]=b;
    d->rev=atomic_load(&epoch);
    if(metadata&2)fi->cache_readdir=1;
    fi->fh=(uintptr_t)d;return 0;
}
static int snapshot(Dir*d,const char*p){
    if(d->view)return 0;
    uint64_t rev=atomic_load(&epoch);
    Bucket *slot=buckets+(hash_name(d->name,2166136261U)%BUCKETS);
    int share=!multi&&p&&strlen(p)<PATH_MAX&&rev==d->rev;
    if(share){
        pthread_mutex_lock(&recent_lock);
        if(!recent_hit(slot,d,p,rev))recent_hit(&wide,d,p,rev);
        pthread_mutex_unlock(&recent_lock);
        if(d->view)return 0;
    }
    Listing *l=calloc(1,sizeof *l);
    if(!l)return -ENOMEM;
    atomic_init(&l->refs,1);
    int rc=read_names(d->branch[0],0,l);
    if(!rc)rc=read_names(d->branch[1],1,l);
    if(rc){drop_list(l);return rc;}
    order(l);
    size_t n=0;
    for(size_t j=0;j<l->count;j++){
        if(n&&!strcmp(l->names[n-1].name,l->names[j].name))continue;
        else l->names[n++]=l->names[j];
    }
    l->count=n;d->view=l;
    if(l->capacity>8192)slot=&wide;
    if(share&&l->capacity*sizeof(Entry)+l->arena_bytes<=4*1024*1024&&rev==atomic_load(&epoch)){
        pthread_mutex_lock(&recent_lock);
        Listing *old=slot->view;
        slot->view=l;atomic_fetch_add(&l->refs,1);
        slot->rev=rev;slot->until=tick()+170000000;
        strcpy(slot->name,p);
        pthread_mutex_unlock(&recent_lock);
        drop_list(old);
    }
    return 0;
}
// Namespace lock held. A directory may acquire its second branch after
// opendir, even under a renamed ancestor. Resolve the pinned FD, never a
// replacement at the saved spelling. An unprovable identity is an error.
static int missing_branch(Dir *d){
    int src=d->branch[0]>=0?hot:cold;
    int dst=src==hot?cold:hot;
    struct stat held,current;
    if(fstat(d->fd,&held))return -errno;
    const char *path=d->name;
    char proc[64],resolved[PATH_MAX];
    if(inspect(src,path,&current)||held.st_ino!=current.st_ino||held.st_dev!=current.st_dev){
        snprintf(proc,sizeof proc,"/proc/self/fd/%d",d->fd);
        ssize_t n=readlink(proc,resolved,sizeof resolved);
        const char *root=base[src==hot?0:1];
        size_t prefix=strlen(root);
        if(n<=(ssize_t)prefix||n>=(ssize_t)sizeof resolved||
           memcmp(root,resolved,prefix)||resolved[prefix]!='/')return -ESTALE;
        resolved[n]=0;
        path=resolved+prefix;
        if(inspect(src,path,&current)||held.st_ino!=current.st_ino||
           held.st_dev!=current.st_dev)return -ESTALE;
    }
    return file_at(dst,path,O_DIRECTORY|O_RDONLY,0,0);
}
static int refresh_branches(Dir *d){
    if(only||(d->branch[0]>=0&&d->branch[1]>=0))return 0;
    int extra=missing_branch(d);
    if(extra<0)return extra==-ENOENT?0:extra;
    d->branch[d->branch[0]<0?0:1]=extra;
    return 0;
}
static int opendir_cb(const char*p,struct fuse_file_info*fi){RD(list_open(p,fi));}
static int readdir_cb(const char*p,void*b,fuse_fill_dir_t fill,off_t o,struct fuse_file_info*fi,enum fuse_readdir_flags flags){
    (void)p;(void)flags;LIVE();if(o<0)return -EINVAL;
    Dir *d=(Dir*)(uintptr_t)fi->fh;
    pthread_mutex_lock(&d->lock);
    READ_LOCK();
    // Rewinding starts a new enumeration. Keep the old snapshot for
    // nonzero cookies, and serialize replacement with concurrent fillers.
    int rc=atomic_load(&blocked)?-EIO:0;
    if(!rc&&!o&&d->rev!=atomic_load(&epoch)){
        drop_list(d->view);d->view=NULL;d->reused=0;
        rc=refresh_branches(d);
    }
    if(!rc)rc=snapshot(d,d->name);
    UNLOCK();
    if(rc){pthread_mutex_unlock(&d->lock);return rc;}
    COUNT(lists,1);
    Listing *l=d->view;
    for(size_t j=(size_t)o;j<l->count;j++){
        Entry *e=l->names+j;
        struct stat st={.st_mode=(mode_t)e->type<<12};
        enum fuse_fill_dir_flags extra=0;
        if(!d->reused&&(metadata&1)&&(flags&FUSE_READDIR_PLUS)&&strcmp(e->name,".")&&strcmp(e->name,"..")&&
           d->rev==atomic_load(&epoch)){
            struct stat full;
            int parent=d->branch[e->priority];
            if(parent>=0&&!fstatat(parent,e->name,&full,AT_SYMLINK_NOFOLLOW)&&
               (S_ISDIR(full.st_mode)||(S_ISREG(full.st_mode)&&full.st_nlink==1))&&
               d->rev==atomic_load(&epoch)){
                st=full;extra=FUSE_FILL_DIR_PLUS;
            }
        }
        if(fill(b,e->name,(extra||e->type)?&st:NULL,(off_t)j+1,extra))break;
    }
    pthread_mutex_unlock(&d->lock);
    return 0;
}
static int releasedir_cb(const char*p,struct fuse_file_info*fi){
    (void)p;Dir *d=(Dir*)(uintptr_t)fi->fh;
    for(int i=0;i<2;i++)if(d->branch[i]>=0)close(d->branch[i]);
    pthread_mutex_destroy(&d->lock);
    drop_list(d->view);free(d->name);free(d);return 0;
}
static int fsyncdir_cb(const char*p,int data,struct fuse_file_info*fi){
    (void)p;(void)data;LIVE();
    Dir *d=(Dir*)(uintptr_t)fi->fh;
    pthread_mutex_lock(&d->lock);
    READ_LOCK();
    int rc=atomic_load(&blocked)?-EIO:refresh_branches(d);
    int branches[2]={d->branch[0],d->branch[1]};
    UNLOCK();
    pthread_mutex_unlock(&d->lock);
    if(rc)return rc;
#ifdef MINI_TEST_FAULTS
    if(getenv("FAIL_SECOND_SYNC")&&branches[1]>=0)return -EIO;
#endif
    for(int i=0;i<2;i++)if(branches[i]>=0&&fsync(branches[i]))return -errno;
    return 0;
}

#include "replace.h"
#include "case.h"
static int rename_same(int root,const char *a,const char *b,unsigned flags){
    int src=parent_fd(root,a,0);
    if(src<0)return src;
    // Common editor saves stay in one directory. A pinned source parent
    // already identifies the destination; do not traverse both layers again.
    size_t parent_len=(size_t)(leaf(a)-a);
    if(parent_len==(size_t)(leaf(b)-b)&&!memcmp(a,b,parent_len)){
        int rc=syscall(SYS_renameat2,src,a+parent_len,src,b+parent_len,flags)?-errno:0;
        close(src);return rc;
    }
    int dst=parent_fd(root,b,1);
    if(dst<0){close(src);return dst;}
    int rc=syscall(SYS_renameat2,src,leaf(a),dst,leaf(b),flags)?-errno:0;
    close(src);close(dst);return rc;
}
static int rename_path(const char *a,const char*b,unsigned flags){
    if(!valid_path(a)||!valid_path(b))return -EINVAL;
    if(flags&~RENAME_NOREPLACE)return -EOPNOTSUPP;
    if(!intact())return -ESTALE;
    struct stat s,t;
    int ha=inspect(hot,a,&s),ca=inspect(cold,a,&t);
    if((!ha&&S_ISDIR(s.st_mode))||(!ca&&S_ISDIR(t.st_mode)))hint_reset();
    else hint_add(b);
    if(smb_case&&(!ha||!ca)&&case_diff(leaf(a),leaf(b))){
        if((ha&&ha!=-ENOENT)||(ca&&ca!=-ENOENT))return -EIO;
        int same=equivalent_parents(a,b,!ha,!ca);
        if(same<0)return same;
        if(same)return change_case(a,b,ha?NULL:&s,ca?NULL:&t);
        // Even when not all branches agree, never report success from
        // a lower-layer no-op for a second alias of the source inode.
        struct stat dest;
        if((!ha&&!inspect(hot,b,&dest)&&dest.st_ino==s.st_ino&&dest.st_dev==s.st_dev)||
           (!ca&&!inspect(cold,b,&dest)&&dest.st_ino==t.st_ino&&dest.st_dev==t.st_dev))
            return -ESTALE;
    }
    if(path_depth(b)>path_depth(a)){
        int rc;
        if(!ha&&S_ISDIR(s.st_mode)&&(rc=depth_check(hot,a+1,path_depth(b))))return rc;
        if(!ca&&S_ISDIR(t.st_mode)&&(rc=depth_check(cold,a+1,path_depth(b))))return rc;
    }
    if(!ha&&!ca){
        if(!S_ISDIR(s.st_mode)||!S_ISDIR(t.st_mode))return -EEXIST;
        int rc=split_rename(a,b,flags);
        if(!rc){
            remember_spelling(hot,s.st_ino,leaf(b));
            remember_spelling(cold,t.st_ino,leaf(b));
        }
        return rc;
    }
    if(ha && ha!=-ENOENT)return ha;
    if(ca && ca!=-ENOENT)return ca;
    if(ha&&ca)return -ENOENT;
    int root=ha?cold:hot;
    struct stat target;
    int other=inspect(ha?hot:cold,b,&target);
    if(!other){
        const struct stat *source=ha?&t:&s;
        pthread_rwlock_t *guard=&io_stripes[source->st_ino%127];
        pthread_rwlock_wrlock(guard);
        int status=replace_file(root,a,b,flags,source,&target);
        if(!status)remember_spelling(root,source->st_ino,leaf(b));
        pthread_rwlock_unlock(guard);
        return status;
    }
    if(other!=-ENOENT)return other;
    const struct stat *source=ha?&t:&s;
    if(!S_ISREG(source->st_mode)||(flags&RENAME_NOREPLACE)){
        int rc=rename_same(root,a,b,flags);
        if(!rc)remember_spelling(root,source->st_ino,leaf(b));
        return rc;
    }
    pthread_rwlock_t *guard=&io_stripes[source->st_ino%127];
    pthread_rwlock_wrlock(guard);
    // An incomplete file may be renamed for inspection but must never
    // displace an existing inode. Check atomically in the lower filesystem.
    if(!whole(root==cold,source->st_ino))flags|=RENAME_NOREPLACE;
    int rc=atomic_load(&blocked)?-EIO:rename_same(root,a,b,flags);
    if(!rc)remember_spelling(root,source->st_ino,leaf(b));
    pthread_rwlock_unlock(guard);
    return rc;
}
static int rename_cb(const char*a,const char*b,unsigned flags){
    heartbeat_check();WRITE_LOCK();
    int rc=atomic_load(&blocked)?-EIO:rename_path(a,b,flags);
    invalidate();UNLOCK();
    if(!rc){expire_aliases(a);expire_aliases(b);}
    return rc;
}
// Keep the inspected parent for unlinkat. For nested paths, opening a
// directory twice through the lower mount was expensive on bulk deletes.
// openat2 still verifies every component including the leaf (NO_XDEV).
static int unlink_probe(int root,const char *p,const char *name,int *parent){
    char prefix[PATH_MAX];
    size_t n=(size_t)(name-p)-1;
    memcpy(prefix,p,n);prefix[n]=0;
    int fd=fast_fd(root,prefix,O_DIRECTORY|O_PATH,0);
    if(fallback(fd))fd=parent_fd(root,p,0);
    if(fd<0)return fd;
    *parent=fd;
    struct stat st;
    int child=fast_fd(fd,name-1,O_PATH,0);
    if(child>=0){
        int rc=fstat(child,&st)?-errno:0;
        close(child);
        if(rc)return rc;
    }else if(!fallback(child))return child;
    else if(fstatat(fd,name,&st,AT_SYMLINK_NOFOLLOW))return -errno;
    if(!S_ISREG(st.st_mode)&&!S_ISDIR(st.st_mode))return -EACCES;
    return 0;
}

static int unlink_nested(const char *p){
    if(!valid_path(p))return -EACCES;
    const char *name=leaf(p);
    int first=-1,second=-1;
    int a=unlink_probe(hot,p,name,&first);
    int b=unlink_probe(cold,p,name,&second);
    int rc=0;
    if(a&&a!=-ENOENT)rc=a;
    else if(b&&b!=-ENOENT)rc=b;
    else if(a&&b)rc=-ENOENT;
    else if(!a&&!b)rc=-EISDIR;
    else if(unlinkat(a?second:first,name,0))rc=-errno;
    if(first>=0)close(first);
    if(second>=0)close(second);
    return rc;
}

static int remove_path(const char*p,int directory){
    if(!directory&&strchr(p+1,'/'))return unlink_nested(p);
    if(directory)hint_reset();
    struct stat a,b;
    int h=inspect(hot,p,&a),c=inspect(cold,p,&b);
    if(h&&h!=-ENOENT)return h;
    if(c&&c!=-ENOENT)return c;
    if(h&&c)return -ENOENT;
    if(!h&&!c){
        if(!directory)return -EISDIR;
        // Check both before touching either. Losing an empty mirror never
        // removes the one visible directory if the second rmdir fails.
        for(int k=0;k<2;k++){
            int fd=file_at(k?cold:hot,p,O_RDONLY|O_DIRECTORY,0,0);
            if(fd<0)return fd;
            DIR *d=fdopendir(fd);
            if(!d){int e=errno;close(fd);return -e;}
            int rc=0;struct dirent *e;errno=0;
            while((e=readdir(d)))if(strcmp(e->d_name,".")&&strcmp(e->d_name,"..")){rc=-ENOTEMPTY;break;}
            if(!rc&&errno)rc=-errno;
            closedir(d);if(rc)return rc;
        }
    }
    for(int k=0;k<2;k++){
        if(k?c:h)continue;
        if(!directory&&!strchr(p+1,'/'))
            return unlinkat(k?cold:hot,p+1,0)?-errno:0;
        int fd=parent_fd(k?cold:hot,p,0);
        if(fd<0)return fd;
        int rc=unlinkat(fd,leaf(p),directory?AT_REMOVEDIR:0)?-errno:0;
        close(fd);if(rc)return rc;
    }
    return 0;
}
// Each regular unlink is one atomic unlinkat, with no cross-layer change.
// Multiple removes can share the barrier. Creates, moves and renames exclude them.
static int unlink_cb(const char*p){
    LIVE();READ_LOCK();
    int rc=atomic_load(&blocked)?-EIO:remove_path(p,0);
    invalidate();UNLOCK();
    if(!rc)expire_aliases(p);
    return rc;
}
static int rmdir_cb(const char*p){
    heartbeat_check();WRITE_LOCK();
    int rc=atomic_load(&blocked)?-EIO:remove_path(p,1);
    invalidate();UNLOCK();
    if(!rc)expire_aliases(p);
    return rc;
}

static int meta_fd(const char *p,struct fuse_file_info *fi,int wr){
    if(fi&&fi->fh){
        int original;memcpy(&original,(void*)(uintptr_t)fi->fh,sizeof original);
        int fd=dup(original);return fd<0?-errno:fd;
    }
    if(!p)return -EBADF;
    return meta_open(p,wr?O_WRONLY:O_RDONLY);
}
static int meta_open(const char *p,int flags){
    int f=file_at(hot,p,flags,0,0);
    if(f==-ENOENT)f=file_at(cold,p,flags,0,0);
    if(f<0)return f;
    struct stat st;
    if(fstat(f,&st)||!(S_ISDIR(st.st_mode)||(S_ISREG(st.st_mode)&&st.st_nlink==1))){
        close(f);return -EPERM;
    }
    return f;
}
#define META_OP(op,wr,mutation) do {heartbeat_check();READ_LOCK();int fd=atomic_load(&blocked)?-EIO:meta_fd(p,fi,wr); \
    int rc=fd<0?fd:(int)(op);if(fd>=0){if(rc<0)rc=-errno;close(fd);if(mutation)invalidate();} UNLOCK();return rc;}while(0)
// A split directory has one logical metadata namespace. Never apply a
// change to an unrelated replacement when libfuse supplies an open handle.
// A failure after one lower mutation seals the view for explicit inspection.
static int companion(int fd,const char *path,struct fuse_file_info *fi){
    struct stat st,other;
    if(fstat(fd,&st))return -errno;
    if(!S_ISDIR(st.st_mode)||only)return -ENOENT;
    if(fi&&fi->fh){
        Dir *d=(Dir*)(uintptr_t)fi->fh;
        if(d->branch[0]<0||d->branch[1]<0)return missing_branch(d);
        int next=dup(d->branch[d->fd==d->branch[0]?1:0]);
        return next<0?-errno:next;
    }
    if(!path)return -EBADF;
    int rc=inspect(hot,path,&other);
    if(rc)return rc;
    if(st.st_ino!=other.st_ino||st.st_dev!=other.st_dev)return -ESTALE;
    int second=file_at(cold,path,O_RDONLY|O_DIRECTORY,0,0);
    if(second<0)return second;
    if(fstat(second,&other)||st.st_uid!=other.st_uid||st.st_gid!=other.st_gid){
        close(second);return -ESTALE;
    }
    return second;
}
#define DIRECTORY_META(op) do { \
    LIVE();WRITE_LOCK(); \
    int first=atomic_load(&blocked)?-EIO:meta_fd(p,fi,0); \
    int second=first<0?-ENOENT:companion(first,p,fi); \
    int rc=first<0?first:((second<0&&second!=-ENOENT)?second:0); \
    if(!rc){ \
        int fd=first; \
        if((op)<0)rc=-errno; \
        else if(second>=0){fd=second;if((op)<0){rc=-errno;SEAL();}} \
    } \
    if(first>=0)close(first); \
    if(second>=0)close(second); \
    invalidate();UNLOCK();return rc; \
}while(0)
static int chmod_cb(const char*p,mode_t m,struct fuse_file_info *fi){DIRECTORY_META(fchmod(fd,m&0777));}
static int chown_cb(const char*p,uid_t u,gid_t g,struct fuse_file_info *fi){DIRECTORY_META(fchown(fd,u,g));}
static int utime_cb(const char*p,const struct timespec tv[2],struct fuse_file_info *fi){DIRECTORY_META(futimens(fd,tv));}
static int truncate_cb(const char*p,off_t n,struct fuse_file_info *fi){META_OP(ftruncate(fd,n),1,1);}
static int listx_cb(const char*p,char*b,size_t n){RD(get_user(p,NULL,b,n));}
static int getx_cb(const char*p,const char*k,char*b,size_t n){RD(get_user(p,k,b,n));}
static int setx_cb(const char*p,const char*k,const char*b,size_t n,int flags){
    if(strncmp(k,"user.",5))WR(change_acl(p,k,b,n,flags,0));
    struct fuse_file_info *fi=NULL;DIRECTORY_META(fsetxattr(fd,k,b,n,flags));
}
static int removex_cb(const char*p,const char*k){
    if(strncmp(k,"user.",5))WR(change_acl(p,k,NULL,0,0,1));
    struct fuse_file_info *fi=NULL;DIRECTORY_META(fremovexattr(fd,k));
}
#include <sys/random.h>
static uint64_t cold_reserve=1ULL<<30;
#include "mover.h"
static void *work(void *arg){
    (void)arg;
    time_t next=time(NULL)+interval, report=time(NULL)+300, prune=0;
    while(!atomic_load(&quitting)){
        if(atomic_load(&blocked))break;
        if(time(NULL)>=prune){
            prune=time(NULL)+86400;
            prune_notices(time(NULL));
        }
        if(telemetry&&time(NULL)>=report){
            emit_stats();report=time(NULL)+300;
        }
        if(interval&&time(NULL)>=next){
            int n=sweep("/",0);
            fprintf(stderr,"scheduled sweep result: %d\n",n);
            next=time(NULL)+interval;
        }
        struct pollfd p={.fd=listenfd,.events=POLLIN};
        if(poll(&p,1,250)<=0)continue;
        int c=accept4(listenfd,NULL,NULL,SOCK_CLOEXEC);
        if(c<0)continue;
        struct ucred cred;
        socklen_t sz=sizeof cred;
        if(getsockopt(c,SOL_SOCKET,SO_PEERCRED,&cred,&sz)||cred.uid!=geteuid()){close(c);continue;}
        char cmd[PATH_MAX+1];p.fd=c;
        if(poll(&p,1,500)>0){
            ssize_t n=recv(c,cmd,sizeof(cmd)-1,MSG_TRUNC);
            if(n>0&&(size_t)n<sizeof cmd){
                cmd[n]=0;
                int rc;
                if(memchr(cmd,0,n))rc=-EINVAL;
                else if(!strcmp(cmd,"FLUSH_STATS")){emit_stats();rc=0;}
                else if(only)rc=-EROFS;
                else rc=!strcmp(cmd,"SCAN")?sweep("/",0):transfer(cmd);
                send(c,&rc,sizeof rc,MSG_NOSIGNAL);
            }
        }
        close(c);
    }
    if(!atomic_load(&quitting))fuse_exit(session);
    return NULL;
}
static void *watch_mounts(void *arg){
    (void)arg;
    while(!atomic_load(&quitting)){
        uint64_t before=atomic_load(&heartbeat);
#ifdef MINI_TEST_FAULTS
        if(before&&getenv("SLOW_PROBE")&&!unlinkat(statefd,"pause-probe",0))usleep(3000000);
#endif
        if(!intact()||(lease>=0&&ioctl(lease,TG_PULSE)<0)){SEAL();fuse_exit(session);break;}
        uint64_t now=tick();
        if(before && now>before+proof_timeout()){
            SEAL();fuse_exit(session);break;
        }
        atomic_store(&heartbeat,now);
        usleep(host_lease?250000:50000);
    }
    return NULL;
}
static void *start(struct fuse_conn_info *conn,struct fuse_config *cfg){
    if(multi){
        unsigned required=FUSE_CAP_POSIX_ACL|FUSE_CAP_DONT_MASK;
        if((conn->capable&required)!=required)_exit(5);
        conn->want|=required;
    }
    unsigned caps=(vector_read?FUSE_CAP_SPLICE_WRITE|FUSE_CAP_SPLICE_MOVE:0)|
                  (vector_write?FUSE_CAP_SPLICE_READ:0);
    conn->want|=(caps|FUSE_CAP_ASYNC_DIO|FUSE_CAP_PARALLEL_DIROPS)&conn->capable;
    if(name_queries)conn->want|=conn->capable&FUSE_CAP_IOCTL_DIR;
    if(metadata&1)conn->want|=conn->capable&(FUSE_CAP_READDIRPLUS|FUSE_CAP_READDIRPLUS_AUTO);
    else conn->want&=~(FUSE_CAP_READDIRPLUS|FUSE_CAP_READDIRPLUS_AUTO);
    fprintf(stderr,"TierFS fd-read=%d fd-write=%d negotiated=%x\n",vector_read,vector_write,conn->want&caps);
    cfg->entry_timeout=multi?0:(metadata?0.5:0.25);cfg->attr_timeout=multi?0:(metadata?0.18:0.03);cfg->negative_timeout=0;
    cfg->direct_io=!pages;
    // Native FDs stay live after unlink. Resolve open handles by FD even
    // without a name instead of exposing libfuse .fuse_hidden placeholders.
    cfg->hard_remove=1;cfg->nullpath_ok=1;
    conn->want&=~FUSE_CAP_WRITEBACK_CACHE;
    session=fuse_get_context()->fuse;
    setup_reads(conn,cfg);
    if(pthread_create(&worker,NULL,work,NULL))_exit(4);
    if(pthread_create(&watcher,NULL,watch_mounts,NULL))_exit(4);
    started=1;
    return NULL;
}
static void finish(void *data){
    (void)data;atomic_store(&quitting,1);revoke_lease();
    if(started){pthread_join(worker,NULL);pthread_join(watcher,NULL);}
    emit_stats();

    drop_list(wide.view);wide.view=NULL;
    for(int k=0;k<BUCKETS;k++){drop_list(buckets[k].view);buckets[k].view=NULL;}
}
static struct fuse_operations ops={
    .ioctl=name_query,.init=start,.destroy=finish,.getattr=attr_cb,.statfs=statfs_cb,
    .open=open_cb,.create=create_cb,.release=release_cb,.read=read_cb,.write=write_cb,
    .fsync=fsync_cb,.flush=flush_cb,.opendir=opendir_cb,.readdir=readdir_cb,
    .releasedir=releasedir_cb,.fsyncdir=fsyncdir_cb,.rename=rename_cb,.unlink=unlink_cb,
    .mkdir=mkdir_cb,.rmdir=rmdir_cb,.utimens=utime_cb,.chmod=chmod_cb,.chown=chown_cb,
    .truncate=truncate_cb,.listxattr=listx_cb,.getxattr=getx_cb,.setxattr=setx_cb,
    .removexattr=removex_cb
};

// Only directories may legitimately overlap on two branches. Fail closed
// for ambiguous namespace entries before admitting any requests.
static int preflight(int a,int b,int depth){
    if(depth>64)return -EOVERFLOW;
    int copy=dirfd_at(a,".");
    if(copy<0)return -errno;
    DIR *ds=fdopendir(copy);
    if(!ds){int e=errno;close(copy);return -e;}
    int rc=0;
    for(;;){
        errno=0;
        struct dirent *ent=readdir(ds);
        if(!ent){rc=-errno;break;}
        const char *n=ent->d_name;
        if(!strcmp(n,".")||!strcmp(n,".."))continue;
        if(!strncasecmp(n,".tierfs-",8)){rc=-EPERM;break;}
        struct stat lhs,rhs;
        if(fstatat(b,n,&rhs,AT_SYMLINK_NOFOLLOW)){
            if(errno==ENOENT)continue;
            rc=-errno;break;
        }
        if(fstatat(a,n,&lhs,AT_SYMLINK_NOFOLLOW)||!S_ISDIR(lhs.st_mode)||!S_ISDIR(rhs.st_mode)){
            rc=-EEXIST;break;
        }
        int l=dirfd_at(a,n),r=dirfd_at(b,n);
        rc=l<0||r<0?-EIO:preflight(l,r,depth+1);
        if(l>=0)close(l);
        if(r>=0)close(r);
        if(rc)break;
    }
    closedir(ds);return rc;
}
static int address(struct sockaddr_un *sa,const char* state){
    sa->sun_family=AF_UNIX;
    int len=snprintf(sa->sun_path,sizeof sa->sun_path,"%s/move.sock",state);
    return len>0 && len<(int)sizeof sa->sun_path?0:-1;
}
static int command(const char *state,const char *cmd){
    struct sockaddr_un sa={0};
    int c=socket(AF_UNIX,SOCK_SEQPACKET|SOCK_CLOEXEC,0),rc;
    if(c<0||address(&sa,state)||connect(c,(struct sockaddr*)&sa,sizeof sa)||
       send(c,cmd,strlen(cmd),MSG_NOSIGNAL)!=(ssize_t)strlen(cmd)||
       recv(c,&rc,sizeof rc,0)!=sizeof rc){perror("control");return 1;}
    close(c);
    if(rc<0){fprintf(stderr,"%s\n",strerror(-rc));return 1;}
    printf("%d\n",rc);return 0;
}
static uint64_t number(const char* s){
    if(!*s||strspn(s,"0123456789")!=strlen(s)||strlen(s)>9)exit(2);
    return strtoull(s,NULL,10);
}
static int overlaps(const char *a,const char*b){
    return !strncmp(a,b,strlen(b))&&(a[strlen(b)]=='/'||a[strlen(b)]==0);
}
int main(int argc,char **argv){
    if(argc==4&&!strcmp(argv[1],"--move"))return command(argv[2],argv[3]);
    if(argc<6){
        fprintf(stderr,"usage: tierfs CACHE DATA STATE MOUNT BINDING64 [lowMiB=4096] [idleSec=600] [intervalSec=0] [rateMiB=64] [group]\n");
        return 2;
    }
    for(int j=0;j<4;j++){
        char *s=realpath(argv[j+1],NULL);
        if(!s||strcmp(s,argv[j+1])||!strcmp(s,"/"))return 2;
        for(int k=0;k<j;k++)if(overlaps(s,argv[k+1])||overlaps(argv[k+1],s))return 2;
        free(s);
    }
    for(int i=0;i<3;i++)base[i]=argv[i+1];
    hot=dirfd_at(AT_FDCWD,base[0]);cold=dirfd_at(AT_FDCWD,base[1]);statefd=dirfd_at(AT_FDCWD,base[2]);
    if(hot<0||cold<0||statefd<0||flock(statefd,LOCK_EX|LOCK_NB))return 2;
    struct stat state;
    if(equivalent(hot,base[1]) || equivalent(hot,base[2]) || equivalent(cold,base[2]))return 2;
    if(fstat(statefd,&state)||state.st_uid!=geteuid()||(state.st_mode&0022))return 2;
    binding=argv[5];
    if(strlen(binding)!=64||strspn(binding,"0123456789abcdef")!=64)return 2;
    mark[0]=getenv("TIER_CACHE_ID");mark[1]=getenv("TIER_DATA_ID");
    if((mark[0]&&strlen(mark[0])!=32)||(mark[1]&&strlen(mark[1])!=32)||!intact())return 2;
    low_bytes=(argc>6?number(argv[6]):4096)<<20;
    resume_bytes=low_bytes+(low_bytes/4>(1ULL<<30)?1ULL<<30:low_bytes/4);
    if(argc>7)settle=number(argv[7]);
    if(argc>8)interval=number(argv[8]);
    if(argc>9)rate=number(argv[9]);
    if(asprintf(&log_path,"%s/rename",base[2])<0)return 2;
    journal=log_path;
    int existing=getenv("TIER_REQUIRE_BINDING")!=NULL;
    int owner=existing?-1:openat(statefd,"binding",O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW,0600);
    if(owner>=0){
        if(write(owner,binding,64)!=64||fsync(owner)||fsync(statefd))return 2;
        close(owner);
    }else{
        char id[65];
        if(!existing&&errno!=EEXIST)return 2;
        owner=openat(statefd,"binding",O_RDONLY|O_NOFOLLOW|O_NONBLOCK);
        if(owner<0||read(owner,id,sizeof id)!=64||memcmp(id,binding,64))return 2;
        close(owner);
    }
    if(getenv("TIER_POSIX_ACL")){
        multi=1;
        if(strcmp(getenv("TIER_POSIX_ACL"),"1")||geteuid()||argc>10||probe_acl(hot)||probe_acl(cold)){
            fprintf(stderr,"native ACL mode unavailable, refusing mount\n");return 5;
        }
    }
    only=getenv("TIER_SINGLE")!=NULL;
    if(only&&(low_bytes||interval||mark[1]))return 2;
    if(only){
        int f=dirfd_at(cold,".");if(f<0)return 2;
        DIR *dir=fdopendir(f);if(!dir)return 2;
        struct dirent *e;errno=0;
        while((e=readdir(dir)))if(strcmp(e->d_name,".")&&strcmp(e->d_name,".."))return 2;
        if(errno)return 2;
        closedir(dir);
    }
    // The maintenance worker holds the exclusive project lock. Reuse
    // the exact pair transaction, without mounting FUSE or opening a socket.
    const char *offline=getenv("TIER_OFFLINE_PAIR");
    if(offline){
        if(!existing||!mark[0]||!mark[1]||only||multi||!valid_path(offline))return 2;
        const char *pending[]={"rename","replace","publish"};
        for(int i=0;i<3;i++){
            struct stat log;
            if(!fstatat(statefd,pending[i],&log,AT_SYMLINK_NOFOLLOW)||errno!=ENOENT)return 3;
        }
        int rc=ad_move(offline);
        if(atomic_load(&blocked))return 3;
        printf("%d\n",rc);
        return 0;
    }
    if(replay()||recover_replace()||recover_copy()||preflight(hot,cold,0)){fprintf(stderr,"unresolved intent; refusing mount\n");return 3;}
    if(getenv("TIER_RECOVER_ONLY"))return 0;
    host_lease=getenv("TIER_HOST_LEASE");
    starting=getenv("TIER_STARTING")!=NULL;
    if(!intact())return 3;
    telemetry=getenv("TIER_TELEMETRY")&&!strcmp(getenv("TIER_TELEMETRY"),"1");
    unlinkat(statefd,"metrics.new",0);
    if(!telemetry)unlinkat(statefd,"metrics.json",0);
    struct sockaddr_un sa={0};
    if(address(&sa,base[2]))return 2;
    control_path=sa.sun_path;
    listenfd=socket(AF_UNIX,SOCK_SEQPACKET|SOCK_CLOEXEC,0);
    if(!lstat(control_path,&state)&&(!S_ISSOCK(state.st_mode)||unlink(control_path)))return 2;
    if(listenfd<0||bind(listenfd,(struct sockaddr*)&sa,sizeof sa)||chmod(control_path,0600)||listen(listenfd,8))return 2;
    char options[224]="default_permissions,fsname=TierFS,subtype=tierfs,nosuid,nodev,noexec";
    if(multi)strcat(options,",allow_other");
    if(argc>10)snprintf(options+strlen(options),100,",allow_other,gid=%u",(unsigned)number(argv[10]));
    // Opt-in projection for a dedicated single-application view. The
    // backing ownership is unchanged. Never combine with native POSIX ACLs.
    const char *owner_uid=getenv("TIER_VIEW_UID");
    if(owner_uid){
        uint64_t uid=number(owner_uid);
        if(!uid||multi||argc<=10)return 2;
        snprintf(options+strlen(options),sizeof options-strlen(options),",uid=%u",(unsigned)uid);
    }
    smb_case=!multi&&getenv("TIER_SMB_CASE")&&!strcmp(getenv("TIER_SMB_CASE"),"1");
    const char *io=getenv("TIER_IO");
    name_queries=!multi&&getenv("TIER_NAME_HINTS")&&!strcmp(getenv("TIER_NAME_HINTS"),"1");
    metadata=multi?0:1;
    if(getenv("TIER_META")){
        metadata=number(getenv("TIER_META"));
        if(metadata>4||(metadata&&multi))return 2;
    }
    if(getenv("TIER_READ_CACHE")){
        if(multi||strcmp(getenv("TIER_READ_CACHE"),"1"))return 2;
        pages=1;
    }
    if(!io||!strcmp(io,"auto"))io="buffer";
    if(getenv("TIER_PASSTHROUGH")){
        if(strcmp(getenv("TIER_PASSTHROUGH"),"read")||pages||multi||strcmp(io,"buffer"))return 2;
        requested=1;
        const char *gate=getenv("TIER_GATE");
        if(gate){
            if(strcmp(gate,"/guardfs")||geteuid())return 2;
            lease=open(gate,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);
            if(lease<0||ioctl(lease,TG_CLAIM)<0){perror("TierFS lease");return 6;}
        }else{
            // Ordinary OrbStack cannot revoke a passthrough handle. Use
            // FD-backed FUSE requests. No lifetime grant of access.
            io="read";
        }
    }
    if(strcmp(io,"buffer")&&strcmp(io,"read")&&strcmp(io,"write")&&strcmp(io,"both"))return 2;
    if((vector_read=!strcmp(io,"both")||!strcmp(io,"read")))ops.read_buf=read_vec;
    if((vector_write=!strcmp(io,"both")||!strcmp(io,"write")))ops.write_buf=write_vec;
    char *args[]={argv[0],"-f","-o",options,argv[4],NULL};
    umask(0); /* VFS has already applied the caller mask. */
    int bg=getenv("TIER_BACKGROUND")!=NULL;
    char *daemon_args[]={argv[0],"-o",options,argv[4],NULL};
    int result=bg?fuse_main(4,daemon_args,&ops,NULL):fuse_main(5,args,&ops,NULL);
    if(lease>=0)close(lease);
    clear_aliases();
    unlink(control_path);close(listenfd);
    close(hot);close(cold);close(statefd);free(log_path);
    return result;
}
