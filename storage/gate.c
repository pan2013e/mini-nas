// A libfuse stacking module for unionfs-fuse. A shared lock covers opening
// handles and namespace/metadata changes. Payload I/O stays on the original
// handles. A separate mover takes the exclusive lock for final publication.
#define FUSE_USE_VERSION 31
#include <fuse3/fuse.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <pthread.h>
#include <sys/statvfs.h>
#include <errno.h>
#include <unistd.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>

typedef struct fuse_file_info Info;
static struct fuse_fs *lower;
static const char *gate;
static int hot=-1,cold=-1,latch=-1;
static pthread_mutex_t admission=PTHREAD_MUTEX_INITIALIZER;
static unsigned active;

static void *start(struct fuse_conn_info *c, struct fuse_config *cfg) {
    fuse_fs_init(lower,c,cfg);
    hot=open(getenv("MINI_CACHE"),O_RDONLY|O_DIRECTORY|O_NOFOLLOW);
    cold=open(getenv("MINI_COLD"),O_RDONLY|O_DIRECTORY|O_NOFOLLOW);
    latch=open(gate,O_RDWR|O_CREAT|O_EXCL|O_NOFOLLOW,0600);
    if(hot<0 || cold<0 || latch<0 || dprintf(latch,"%d\n",(int)getpid())<=0) _exit(1);
    return NULL;
}
static void finish(void *unused) {
    (void)unused;
    unlink(gate);
    close(hot);close(cold);close(latch);
    fuse_fs_destroy(lower);
}
// Concurrent ordinary requests share one flock. A dead publisher leaves
// a 64-byte latch: do not let an SMB mutation expose a stale lower copy.
static int admit(void) {
    int ok=0;
    pthread_mutex_lock(&admission);
    if(active)ok=1;
    else if(flock(latch,LOCK_SH)==0){
        struct stat state;
        if(fstat(latch,&state)==0 && state.st_size>0 && state.st_size<32)ok=1;
        else flock(latch,LOCK_UN);
    }
    if(ok)++active;
    pthread_mutex_unlock(&admission);
    return ok;
}
static void leave(void){
    pthread_mutex_lock(&admission);
    if(--active==0)flock(latch,LOCK_UN);
    pthread_mutex_unlock(&admission);
}
#define GATED(action) do { if(!admit())return -EIO; \
    int rc=(action); leave(); return rc; } while(0)
#define FILEOP(name,decl,...) static int g_##name decl { GATED(fuse_fs_##name(lower,p,__VA_ARGS__)); }
FILEOP(open,(const char*p,Info*i),i)
FILEOP(create,(const char*p,mode_t mode,Info*i),mode,i)
// unionfs renames just one branch. Reject split directories and replacements
// across branches rather than creating a shadow file that reappears on delete.
static int present(int dir,const char *path){
    struct stat s;
    if(fstatat(dir,path+1,&s,AT_SYMLINK_NOFOLLOW)==0)return 1;
    return errno==ENOENT ? 0 : -1;
}
static int checked_rename(const char*p,const char*n,unsigned flags){
    int a=present(hot,p),b=present(cold,p);
    if(a<0||b<0)return -EIO;
    if(a&&b)return -EBUSY;
    if(!a&&!b)return -ENOENT;
    if(present(a?cold:hot,n)!=0)return -EEXIST;
    return fuse_fs_rename(lower,p,n,flags);
}
static int g_rename(const char*p,const char*n,unsigned flags){
    GATED(checked_rename(p,n,flags));
}
FILEOP(mkdir,(const char*p,mode_t m),m)
FILEOP(truncate,(const char*p,off_t size,Info*i),size,i)
FILEOP(chmod,(const char*p,mode_t m,Info*i),m,i)
FILEOP(chown,(const char*p,uid_t u,gid_t g,Info*i),u,g,i)
FILEOP(utimens,(const char*p,const struct timespec tv[2],Info*i),tv,i)
FILEOP(setxattr,(const char*p,const char*k,const char*v,size_t n,int flags),k,v,n,flags)
FILEOP(removexattr,(const char*p,const char*k),k)
static int g_unlink(const char*p){GATED(fuse_fs_unlink(lower,p));}
static int g_rmdir(const char*p){GATED(fuse_fs_rmdir(lower,p));}
static int g_mknod(const char*p,mode_t mode,dev_t d){
    if(!S_ISREG(mode))return -EPERM;
    GATED(fuse_fs_mknod(lower,p,mode,d));
}
// FUSE open handles pin a lower fd until release, even if a client only reads.
// Decline symlink/hardlink creation in this staging view.
static int attr(const char*p,struct stat*s,Info*i){return fuse_fs_getattr(lower,p,s,i);}
static int readfile(const char*p,char*b,size_t n,off_t o,Info*i){return fuse_fs_read(lower,p,b,n,o,i);}
// Keep a known partial upload out of both movers. The state volume is
// separate from the cache so ENOSPC does not prevent recording the inode.
static void incomplete(const char *p){
    struct stat st;
    char record[128];
    if(!p || fstatat(hot,p+1,&st,AT_SYMLINK_NOFOLLOW)!=0 || !S_ISREG(st.st_mode))return;
    snprintf(record,sizeof record,"/work/incomplete-%llu",(unsigned long long)st.st_ino);
    int fd=open(record,O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC,0600);
    if(fd>=0){fsync(fd);close(fd);}
    else if(errno!=EEXIST)perror("could not flag incomplete cache write");
}
static int writefile(const char*p,const char*b,size_t n,off_t o,Info*i){
    int r=fuse_fs_write(lower,p,b,n,o,i);
    if((r>=0&&(size_t)r<n) || r==-ENOSPC || r==-EDQUOT || r==-EIO || r==-ENODEV)
        incomplete(p);
    return r;
}
static int syncfile(const char*p,int d,Info*i){return fuse_fs_fsync(lower,p,d,i);}
static int flushfile(const char*p,Info*i){return fuse_fs_flush(lower,p,i);}
static int releasefile(const char*p,Info*i){return fuse_fs_release(lower,p,i);}
static int stats(const char*p,struct statvfs*s){(void)p;
    // New files land on the first branch. Summing the two branch capacities
    // lets clients start uploads that cannot fit on that branch.
    return fstatvfs(hot,s)==0?0:-errno;}
static int odir(const char*p,Info*i){return fuse_fs_opendir(lower,p,i);}
static int rdir(const char*p,void*b,fuse_fill_dir_t fill,off_t o,Info*i,enum fuse_readdir_flags f){return fuse_fs_readdir(lower,p,b,fill,o,i,f);}
static int cdir(const char*p,Info*i){return fuse_fs_releasedir(lower,p,i);}
static int sdir(const char*p,int d,Info*i){return fuse_fs_fsyncdir(lower,p,d,i);}
static int getx(const char*p,const char*k,char*v,size_t n){return fuse_fs_getxattr(lower,p,k,v,n);}
static int listx(const char*p,char*v,size_t n){return fuse_fs_listxattr(lower,p,v,n);}
static const struct fuse_operations ops={
    .init=start,.destroy=finish,.getattr=attr,.open=g_open,.create=g_create,
    .read=readfile,.write=writefile,.flush=flushfile,.release=releasefile,
    .fsync=syncfile,.statfs=stats,.opendir=odir,.readdir=rdir,.releasedir=cdir,
    .fsyncdir=sdir,.mkdir=g_mkdir,.rmdir=g_rmdir,.mknod=g_mknod,
    .rename=g_rename,.unlink=g_unlink,.utimens=g_utimens,.truncate=g_truncate,
    .chmod=g_chmod,.chown=g_chown,.getxattr=getx,.listxattr=listx,
    .setxattr=g_setxattr,.removexattr=g_removexattr
};
static struct fuse_fs *factory(struct fuse_args *args,struct fuse_fs **fs) {
    (void)args;
    gate=getenv("MINI_GATE");
    const char *prefix="/run/samba/gate-";
    if(!getenv("MINI_CACHE")||!getenv("MINI_COLD")||!fs[0]||fs[1]||!gate||strncmp(gate,prefix,strlen(prefix)))return NULL;
    const char *id=gate+strlen(prefix);
    if(strlen(id)!=64||strspn(id,"0123456789abcdef")!=64)return NULL;
    lower=fs[0];
    return fuse_fs_new(&ops,sizeof ops,NULL);
}
FUSE_REGISTER_MODULE(nasgate,factory);
