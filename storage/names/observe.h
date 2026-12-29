// SPDX-License-Identifier: GPL-3.0-or-later
// A local administrator can arm a bounded synthetic directory trace in
// /run/samba (tmpfs). No packet bodies, user names or non-test filenames.
#include <sys/file.h>
#include <time.h>
#include "smbd/globals.h"
#define TRACE_CFG "/run/samba/save-window"
#define TRACE_OUT "/run/samba/save-events"
struct trace_scope {
    char root[128];
    char view[96];
    long expires,checked;
};
static struct trace_scope watch;

static bool in_scope(vfs_handle_struct *h,const char *dir,const char *base,
                     char *hex,size_t cap)
{
    time_t now=time(NULL);
    if (watch.checked!=now) {
        int fd;
        char buf[320];
        struct stat st;
        watch.checked=now;
        watch.expires=0;
        fd=open(TRACE_CFG,O_RDONLY|O_CLOEXEC|O_NOFOLLOW|O_NONBLOCK);
        if (fd<0) return false;
        ssize_t n=read(fd,buf,sizeof buf-1);
        bool ok=n>0 && !fstat(fd,&st) && S_ISREG(st.st_mode) && !st.st_uid &&
                !(st.st_mode&022) && st.st_nlink==1;
        close(fd);
        if (!ok) return false;
        buf[n]=0;
        if (sscanf(buf,"%95s %127s %ld",watch.view,watch.root,&watch.expires)!=3)
            watch.expires=0;
    }
    if (watch.expires<=now || !h->conn->connectpath ||
        strcmp(watch.view,h->conn->connectpath)) return false;
    char path[768];
    if (!base) return false;
    int n=dir && strcmp(dir,".") && *dir ?
        snprintf(path,sizeof path,"%s/%s",dir,base):snprintf(path,sizeof path,"%s",base);
    if (n<=0 || (size_t)n>=sizeof path) return false;
    size_t len=strlen(watch.root);
    if ((size_t)n<len || strncmp(path,watch.root,len) ||
        (path[len] && path[len]!='/')) return false;
    const unsigned char *p=(const unsigned char*)path+len;
    if (!*p) {memcpy(hex,"-",2);return true;}
    static const char digits[]="0123456789abcdef";
    size_t i=0;
    for (;*p && i+2<cap;p++) {
        hex[i++]=digits[*p>>4];
        hex[i++]=digits[*p&15];
    }
    hex[i]=0;
    return true;
}

static void trace_event(vfs_handle_struct *h,const char *op,const char *parent,
        const char *name,const char *to_parent,const char *to,
        uint64_t mid,uint64_t fnum,uint32_t access,uint32_t sharing,
        uint32_t requested,uint32_t granted,uint32_t flags,uint32_t rc)
{
    int saved=errno;
    char src[1024],dst[1024]="-";
    if (!in_scope(h,parent,name,src,sizeof src)) goto done;
    if (to && !in_scope(h,to_parent,to,dst,sizeof dst))memcpy(dst,"-",2);
    int fd=open(TRACE_OUT,O_CLOEXEC|O_NOFOLLOW|O_NONBLOCK|O_APPEND|O_RDWR);
    if (fd<0) goto done;
    struct stat st;
    if (!fstat(fd,&st) && S_ISREG(st.st_mode) && !st.st_uid && st.st_nlink==1 &&
        st.st_size<16774000 && !flock(fd,LOCK_EX|LOCK_NB)) {
        struct timeval tv;
        gettimeofday(&tv,NULL);
        long long stamp=(long long)tv.tv_sec*1000000+tv.tv_usec;
        char start[32]={0},line[2560];
        ssize_t n=pread(fd,start,sizeof start-1,0);
        long long first=n==0?stamp:atoll(start);
        if (n>=0 && first>0 && stamp>=first && stamp-first<1200000000LL) {
            int size=snprintf(line,sizeof line,
              "%lld %d %s %llu %llu %x %x %x %x %x %x %s %s\n",
              stamp,(int)getpid(),op,(unsigned long long)mid,(unsigned long long)fnum,
              access,sharing,requested,granted,flags,rc,src,dst);
            if (size>0 && (size_t)size<sizeof line) {
                ssize_t ignored=write(fd,line,size);
                (void)ignored;
            }
        }
    }
    close(fd);
done:
    errno=saved;
}

static const char *trace_parent(const files_struct *p)
{
    return (p && p->fsp_name)?p->fsp_name->base_name:NULL;
}
static int trace_close(vfs_handle_struct *h,files_struct *fsp)
{
    uint64_t id=fsp->fnum,mid=fsp->mid;
    bool report=!fsp->fsp_flags.is_pathref;
    // Samba reaches this hook before the FUSE handle is released. Do not
    // treat ordinary closes, file size or a successful flush as completion
    // evidence. The client might never have sent its intended final size.
    if (report && fsp->fsp_flags.modified && !fsp->fsp_flags.is_directory &&
        fsp->conn && fsp->conn->sconn && fsp->conn->sconn->client &&
        !smbXsrv_client_valid_connections(fsp->conn->sconn->client)) {
        int saved=errno;
        int fd=fsp_get_io_fd(fsp);
        unsigned int notice=1;
        if (fd>=0 && ioctl(fd,TN_UPLOAD_LOST,&notice)<0)
            DBG_WARNING("TierFS upload notice unavailable (%d)\n",errno);
        errno=saved;
    }
    int rc=SMB_VFS_NEXT_CLOSE(h,fsp);
    if(report)trace_event(h,"fdclose",NULL,trace_parent(fsp),NULL,NULL,mid,id,
                         0,0,0,0,0,rc?errno:0);
    return rc;
}
static int trace_unlink(vfs_handle_struct *h,files_struct *p,
                        const struct smb_filename *file,int flags)
{
    int rc=SMB_VFS_NEXT_UNLINKAT(h,p,file,flags);
    trace_event(h,"unlink",trace_parent(p),file->base_name,NULL,NULL,0,0,0,0,0,0,
                flags,rc?errno:0);
    return rc;
}
static DIR *trace_enum(vfs_handle_struct *h,files_struct *fsp,const char *mask,uint32_t attr)
{
    DIR *d=SMB_VFS_NEXT_FDOPENDIR(h,fsp,mask,attr);
    trace_event(h,"enum",NULL,trace_parent(fsp),NULL,NULL,fsp->mid,fsp->fnum,
                0,0,0,0,attr,d?0:errno);
    return d;
}
// A pathname failure can precede CREATE, and Samba can reject a rename
// before renameat. Record pathref lookup errors separately from NTSTATUS.
static int trace_openat(vfs_handle_struct *h,const files_struct *dir,
        const struct smb_filename *name,files_struct *file,const struct vfs_open_how *how)
{
    if ((how->flags & O_PATH) && !file->fsp_flags.is_pathref &&
        !(name->flags & SMB_FILENAME_POSIX_PATH) && !h->conn->case_sensitive &&
        possible_alias(name->base_name)){
        char actual[256]={0};
        if ((how->resolve & VFS_OPEN_HOW_RESOLVE_NO_SYMLINKS) ||
            directory_alias_at(dir,name->base_name,actual)){
            errno=ENOENT;
            return -1;
        }
    }
    int rc=SMB_VFS_NEXT_OPENAT(h,dir,name,file,how);
    if (rc<0) {
        const char *parent=strchr(name->base_name,'/')?NULL:trace_parent(dir);
        trace_event(h,"lookup_error",parent,name->base_name,NULL,NULL,0,0,
                    0,0,0,0,how->flags,errno);
    }
    return rc;
}
