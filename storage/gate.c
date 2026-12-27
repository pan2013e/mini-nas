// A libfuse stacking module for unionfs-fuse. A shared lock covers opening
// handles and namespace/metadata changes. Payload I/O stays on the original
// handles. A separate mover takes the exclusive lock for final publication.
#define FUSE_USE_VERSION 31
#include <fuse3/fuse.h>
#include <sys/file.h>
#include <sys/statvfs.h>
#include <errno.h>
#include <unistd.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>

typedef struct fuse_file_info Info;
static struct fuse_fs *lower;
static const char *gate;
static int ready;

static void *start(struct fuse_conn_info *c, struct fuse_config *cfg) {
    fuse_fs_init(lower,c,cfg);
    int fd=open(gate,O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW,0600);
    if(fd<0 || dprintf(fd,"%d\n",(int)getpid())<=0) _exit(1);
    close(fd);
    ready=1;
    return NULL;
}
static void finish(void *unused) {
    (void)unused;
    ready=0;
    unlink(gate);
    fuse_fs_destroy(lower);
}
static int admit(void) {
    if(!ready)return -1;
    int fd=open(gate,O_RDONLY|O_NOFOLLOW|O_CLOEXEC);
    if(fd>=0&&flock(fd,LOCK_SH)==0)return fd;
    if(fd>=0)close(fd);
    return -1;
}
#define GATED(action) do { int fd=admit(); if(fd<0)return -EIO; \
    int rc=(action); close(fd); return rc; } while(0)
#define FILEOP(name,decl,...) static int g_##name decl { GATED(fuse_fs_##name(lower,p,__VA_ARGS__)); }
FILEOP(open,(const char*p,Info*i),i)
FILEOP(create,(const char*p,mode_t mode,Info*i),mode,i)
FILEOP(rename,(const char*p,const char*n,unsigned flags),n,flags)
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
static int writefile(const char*p,const char*b,size_t n,off_t o,Info*i){return fuse_fs_write(lower,p,b,n,o,i);}
static int syncfile(const char*p,int d,Info*i){return fuse_fs_fsync(lower,p,d,i);}
static int flushfile(const char*p,Info*i){return fuse_fs_flush(lower,p,i);}
static int releasefile(const char*p,Info*i){return fuse_fs_release(lower,p,i);}
static int stats(const char*p,struct statvfs*s){return fuse_fs_statfs(lower,p,s);}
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
    if(!fs[0]||fs[1]||!gate||strncmp(gate,prefix,strlen(prefix)))return NULL;
    const char *id=gate+strlen(prefix);
    if(strlen(id)!=64||strspn(id,"0123456789abcdef")!=64)return NULL;
    lower=fs[0];
    return fuse_fs_new(&ops,sizeof ops,NULL);
}
FUSE_REGISTER_MODULE(nasgate,factory);
