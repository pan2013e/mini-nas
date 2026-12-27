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
// Pause new requests on stale proof. Only the independent watcher can
// resume them after checking both devices and the approved host lease.
// The experimental kernel lease cannot be extended in userspace.
static uint64_t proof_timeout(void){
    return lease>=0?2000000000ULL:(host_lease?16000000000ULL:6000000000ULL);
}
static void heartbeat_check(void){
    uint64_t t=atomic_load(&heartbeat);
    if(!t||tick()<=t+2000000000ULL)return;
    uint64_t deadline=t+proof_timeout();
    while(!atomic_load(&blocked)){
        if(lease>=0||tick()>deadline){SEAL();return;}
        usleep(10000);
        uint64_t refreshed=atomic_load(&heartbeat);
        if(refreshed!=t&&tick()<=refreshed+2000000000ULL)return;
    }
}
