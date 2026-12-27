// Optional Linux ACL mode. Only on native backing filesystems that accept
// and actually enforce the POSIX ACL representation. Never emulate ACLs
// via user.* and never combine this with the synthetic group mapping.
#define ACCESS "system.posix_acl_access"
#define DEFAULT "system.posix_acl_default"
static int acl_key(const char *k){
    return !strcmp(k,ACCESS)||!strcmp(k,DEFAULT);
}
static int probe_acl(int root){
    // Use anonymous files, so no probe artifacts can remain after a crash.
    int f=openat(root,".",O_TMPFILE|O_RDWR|O_CLOEXEC,0600);
    if(f<0)return -1;
    static const unsigned char acl[]={
        2,0,0,0, 1,0,6,0,255,255,255,255, 2,0,4,0,33,78,0,0,
        4,0,0,0,255,255,255,255, 16,0,4,0,255,255,255,255,
        32,0,0,0,255,255,255,255};
    unsigned char v[sizeof acl];
    struct stat s;
    int fail=fsetxattr(f,ACCESS,acl,sizeof acl,0)||
        fgetxattr(f,ACCESS,v,sizeof v)!=sizeof acl||memcmp(v,acl,sizeof v)||
        fstat(f,&s)||(s.st_mode&0777)!=0640;
    close(f);return fail;
}
static int inherited(int fd,unsigned char *buf){
    int n=fgetxattr(fd,DEFAULT,buf,4096);
    return n<0?(errno==ENODATA?0:-errno):n;
}
// If a mirror already exists we can only delegate inheritance to its
// backing filesystem when it agrees with the visible parent's default ACL.
static int create_as_caller(int root,const char*p,mode_t mode,int flags,int dir){
    struct fuse_context *ctx=fuse_get_context();
    int d=parent_fd(root,p,1);
    if(d<0)return d;
    int e=0;
    unsigned char a[4096],b[4096];
    int n=inherited(d,a);
    if(n<0){e=n;goto done;}
    if(root==cold){
        int h=parent_fd(hot,p,0);
        if(h>=0){
            int len=inherited(h,b);
            close(h);
            if(n!=len||memcmp(a,b,n)){e=-ESTALE;goto done;}
        }else if(h!=-ENOENT){e=h;goto done;}
    }
    mode&=0777;
    if(!n)mode&=~ctx->umask;
    if(dir&&mkdirat(d,leaf(p),mode)){e=-errno;goto done;}
    int fd=dir?dirfd_at(d,leaf(p)):openat(d,leaf(p),flags|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK,mode);
    if(fd<0){e=-errno;if(dir)unlinkat(d,leaf(p),AT_REMOVEDIR);goto done;}
    if(fchown(fd,ctx->uid,ctx->gid)){
        e=-errno;close(fd);
        if(unlinkat(d,leaf(p),dir?AT_REMOVEDIR:0))SEAL();
    }else if(dir)close(fd);
    else e=fd;
done:
    close(d);return e;
}
static int change_acl(const char*p,const char*k,const char*b,size_t n,int flags,int remove){
    if(!multi||!acl_key(k))return -EOPNOTSUPP;
    struct stat st;
    int d=resolve(p,&st);
    if(d<0)return d;
    uid_t uid=fuse_get_context()->uid;
    if(uid&&uid!=st.st_uid)return -EPERM;
    if(!S_ISDIR(st.st_mode)&&st.st_nlink!=1)return -EPERM;
    int f=file_at(d,p,O_RDONLY,0,0);
    if(f<0)return f;
    int second=companion(f,p,NULL);
    if(second<0&&second!=-ENOENT){close(f);return second;}
    int rc=remove?fremovexattr(f,k):fsetxattr(f,k,b,n,flags);
    if(rc<0)rc=-errno;
    else if(second>=0 && (remove?fremovexattr(second,k):fsetxattr(second,k,b,n,flags))<0){
        rc=-errno;SEAL();
    }
    if(second>=0)close(second);
    close(f);return rc;
}
