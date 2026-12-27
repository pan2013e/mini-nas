// Linux openat2 UAPI. No traversal via symlinks, magic links or child mounts.
// ENOSYS and unsupported sandbox policies retain the original fd walk.
struct how42 { uint64_t flags,mode,resolve; };
static int fast_fd(int root,const char *p,int flags,mode_t mode){
    struct how42 h={.flags=(unsigned)(flags|O_NOFOLLOW|O_CLOEXEC|((flags&O_PATH)?0:O_NONBLOCK)),
        .mode=(flags&O_CREAT)?mode:0,.resolve=0x01|0x04|0x08};
    int f=syscall(SYS_openat2,root,p+1,&h,sizeof h);
    if(f>=0)return f;
    return -errno;
}
static int fallback(int e){return e==-ENOSYS||e==-EPERM||e==-EINVAL;}
static atomic_uint_fast64_t heartbeat;
static void heartbeat_check(void){
    uint64_t t=atomic_load(&heartbeat);
    if(t&&tick()>t+2000000000ULL){SEAL();}
}
