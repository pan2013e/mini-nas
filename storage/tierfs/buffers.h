// Optional FD-backed FUSE buffers. The kernel and backing filesystem
// decide whether splice is usable. Retain buffered operations as control.
static int read_vec(const char*p,struct fuse_bufvec**out,size_t n,off_t o,struct fuse_file_info*fi){
    (void)p;LIVE();
    COUNT(t_reads,1);
    struct fuse_bufvec *v=malloc(sizeof *v);
    if(!v)return -ENOMEM;
    *v=(struct fuse_bufvec)FUSE_BUFVEC_INIT(n);
    v->buf[0].flags=FUSE_BUF_IS_FD|FUSE_BUF_FD_SEEK;
    v->buf[0].fd=raw(fi);v->buf[0].pos=o;
    *out=v;return 0;
}
static int write_vec(const char*p,struct fuse_bufvec*in,off_t o,struct fuse_file_info*fi){
    (void)p;LIVE();
    size_t n=fuse_buf_size(in);
    struct fuse_bufvec v=FUSE_BUFVEC_INIT(n);
    v.buf[0].flags=FUSE_BUF_IS_FD|FUSE_BUF_FD_SEEK;
    v.buf[0].fd=raw(fi);v.buf[0].pos=o;
    pthread_rwlock_t *guard=write_guard(fi);
    pthread_rwlock_rdlock(guard);
    ssize_t r=fuse_buf_copy(&v,in,FUSE_BUF_SPLICE_MOVE);
    int rc=checked(fi,r,n);
    pthread_rwlock_unlock(guard);
    return rc;
}
