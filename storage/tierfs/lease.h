// Disposable VM helper ABI. No raw lower FD is ever passed to FUSE.
// Without the optional driver, every read still traverses the daemon.
#include <sys/ioctl.h>
#define TG_CLAIM _IO('G',0x40)
#define TG_PULSE _IO('G',0x43)
#define TG_BLOCK _IO('G',0x41)
#define TG_VERIFY _IO('G',0x42)
static int lease=-1;
static unsigned long long lease_seq;
static void revoke_lease(void){
    if(lease>=0&&ioctl(lease,TG_BLOCK)<0)_exit(21);
}
static int gated_fd(int fd){
    char name[64];
    snprintf(name,sizeof name,"%d-%llu",fd,++lease_seq);
    int gate=openat(lease,name,O_RDONLY|O_CLOEXEC|O_NOFOLLOW);
    if(gate<0)return -1;
    if(ioctl(gate,TG_VERIFY,fd)){close(gate);return -1;}
    return gate;
}
