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
static int record_io(int fd,void *buf,size_t len,int writing){
    unsigned char *p=buf;
    while(len){
        ssize_t n=writing?write(fd,p,len):read(fd,p,len);
        if(n<0&&errno==EINTR)continue;
        if(n<=0)return 0;
        p+=n;len-=n;
    }
    return 1;
}
static int put_record(int fd,const void *p,size_t n){
    uint32_t suffix[2]={0x54463432,record_crc(p,n)};
    return record_io(fd,(void*)p,n,1)&&record_io(fd,suffix,sizeof suffix,1)&&!fsync(fd);
}
static int get_record(int fd,void *p,size_t n){
    uint32_t suffix[2];
    return record_io(fd,p,n,0)&&record_io(fd,suffix,sizeof suffix,0)&&
        suffix[0]==0x54463432&&suffix[1]==record_crc(p,n);
}
