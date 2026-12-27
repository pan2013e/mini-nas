// Linux FUSE backing registrations are per connection. Each live inode
// gets at most one registration, shared across simultaneous opens. Writers retain DIRECT_IO.
// Stable UAPI layout from include/uapi/linux/fuse.h, independent of
// distribution linux-headers (older than the running kernel on some hosts).
#include <sys/ioctl.h>
#include <fuse3/fuse_lowlevel.h>
struct tier_backing_map {int32_t fd;uint32_t flags;uint64_t reserved;};
_Static_assert(sizeof(struct tier_backing_map)==16,"FUSE ABI");
#define TIER_BACKING_OPEN _IOW(229,1,struct tier_backing_map)
#define TIER_BACKING_CLOSE _IOW(229,2,uint32_t)
static int requested,device=-1;
static unsigned registrations,detached,reused,misses;

static void setup_reads(struct fuse_conn_info *conn,struct fuse_config *cfg){
    if(!requested)return;
    if(lease<0){fprintf(stderr,"REVOCABLE per-request FD path\n");return;}
    if(!(conn->capable_ext&FUSE_CAP_PASSTHROUGH)){
        fprintf(stderr,"TierFS passthrough unavailable, using direct reads\n");
        return;
    }
    conn->want|=FUSE_CAP_PASSTHROUGH;
    conn->max_backing_stack_depth=FUSE_BACKING_STACKED_OVER;
    device=fuse_session_fd(fuse_get_session(session));
    // cfg->direct_io overrides per-file direct_io in libfuse.
    cfg->direct_io=0;
}
// pinlock held for registration and release.
static void attach_read(Handle *h,const struct stat *st,struct fuse_file_info *fi){
    if(device<0)return;
    int eligible=st->st_size>=(1<<20)&&(fi->flags&O_ACCMODE)==O_RDONLY&&
                 !(fi->flags&(O_CREAT|O_TRUNC|O_DIRECT));
    for(Handle *q=pins[h->ino%257];q;q=q->next){
        if(q->dev!=h->dev||q->ino!=h->ino)continue;
        // Never mix an inode in the ordinary mode with a newly mapped open.
        if(!eligible||!q->backing)return;
        h->backing=q->backing;
        reused++;
        break;
    }
    if(!h->backing&&!eligible)return;
    if(!h->backing){
        int wrapped=gated_fd(h->fd);
        if(wrapped<0){misses++;return;}
        struct tier_backing_map map={.fd=wrapped};
        int id=ioctl(device,TIER_BACKING_OPEN,&map);
        int saved=errno;close(wrapped);errno=saved;
        if(id<=0){
            if(!misses++)fprintf(stderr,"TierFS backing unavailable, direct fallback errno=%d\n",errno);
            return;
        }
        h->backing=id;
        if(!registrations++)fprintf(stderr,"TierFS kernel read backing registered\n");
    }
    fi->backing_id=h->backing;
    fi->direct_io=!eligible;
}
static void detach_read(Handle *h){
    if(!h->backing)return;
    for(Handle *q=pins[h->ino%257];q;q=q->next)if(q->backing==h->backing)return;
    uint32_t id=h->backing;
    if(ioctl(device,TIER_BACKING_CLOSE,&id)<0){perror("TierFS detach");SEAL();}
    else detached++;
}
