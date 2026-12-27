// Versioned lab record. Detect torn and same-length damaged records before
// replaying a single path. This is an integrity check, not authentication.
static uint32_t record_crc(const void *ptr,size_t n){
    const unsigned char *p=ptr;
    uint32_t c=~0U;
    while(n--){
        c^=*p++;
        for(int k=0;k<8;k++)c=(c>>1)^(0xedb88320u&-(c&1));
    }
    return ~c;
}
static int put_record(int fd,const void *p,size_t n){
    uint32_t suffix[2]={0x54463432,record_crc(p,n)};
    return write(fd,p,n)==(ssize_t)n&&write(fd,suffix,sizeof suffix)==sizeof suffix&&!fsync(fd);
}
static int get_record(int fd,void *p,size_t n){
    uint32_t suffix[2];
    return read(fd,p,n)==(ssize_t)n&&read(fd,suffix,sizeof suffix)==sizeof suffix&&
        suffix[0]==0x54463432&&suffix[1]==record_crc(p,n);
}
