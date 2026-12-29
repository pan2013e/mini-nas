// Two ordinary files, one publication decision. Never convert a resource
// fork to an xattr or treat a ._ prefix alone as permission to move it.
#define AD_MAGIC 0x00051607U
#define AD_RECORD 0x41445031U
struct ad_member {
    uint64_t source,target,size;
    int64_t sec,nsec;
    uint32_t uid,gid,mode,crc;
    char temp[64];
};
struct ad_record {
    uint32_t magic,committed;
    char id[65],path[PATH_MAX];
    struct ad_member part[2];
};
_Static_assert(sizeof(struct ad_record)+8<16384,"pair journal must fit offline checker");

static uint32_t ad_be32(const unsigned char *p){
    return ((uint32_t)p[0]<<24)|((uint32_t)p[1]<<16)|((uint32_t)p[2]<<8)|p[3];
}
// Recognize the v2 envelope and bounds of its entries. The payload is opaque.
static int ad_format(int fd,uint64_t size){
    unsigned char b[26+12*64];
    if(size<38)return 0;
    if(exact_io(fd,(char*)b,26,0,0,NULL))return -EIO;
    if(ad_be32(b)!=AD_MAGIC||ad_be32(b+4)!=0x20000)return 0;
    unsigned n=(b[24]<<8)|b[25];
    if(!n||n>64||size<26+12*n)return 0;
    if(exact_io(fd,(char*)b+26,12*n,26,0,NULL))return -EIO;
    int recognized=0;
    for(unsigned i=0;i<n;i++){
        const unsigned char *e=b+26+i*12;
        uint32_t kind=ad_be32(e);
        uint64_t pos=ad_be32(e+4),len=ad_be32(e+8);
        if(pos<26+12*n||pos+len>size)return 0;
        for(unsigned j=0;j<i;j++){
            const unsigned char *old=b+26+j*12;
            uint64_t a=ad_be32(old+4),width=ad_be32(old+8);
            if(ad_be32(old)==kind||(len&&width&&pos<a+width&&a<pos+len))return 0;
        }
        if(kind==2||(kind==9&&len>=32))recognized=1;
    }
    return recognized;
}
static int ad_side(const char *p,char *out){
    const char *n=leaf(p);
    if(!strncmp(n,"._",2)||strlen(n)>NAME_MAX-2)return -EMLINK;
    if(snprintf(out,PATH_MAX,"%.*s._%s",(int)(n-p),p,n)>=PATH_MAX)return -EMLINK;
    return 0;
}
static int ad_matches(const struct ad_member *m,const struct stat *s,uint64_t ino){
    return S_ISREG(s->st_mode)&&s->st_ino==ino&&(uint64_t)s->st_size==m->size&&
           s->st_mtim.tv_sec==m->sec&&s->st_mtim.tv_nsec==m->nsec&&
           s->st_uid==m->uid&&s->st_gid==m->gid&&s->st_mode==m->mode;
}
static int ad_attrs(int a,int b){
    char keys[8192];
    ssize_t len=flistxattr(a,keys,sizeof keys);
    if(len<0)return -errno;
    for(char *k=keys;k<keys+len;k+=strlen(k)+1){
        ssize_t n=fgetxattr(a,k,NULL,0);
        if(n<0||n>65536)return -EOPNOTSUPP;
        size_t width=n?(size_t)n:1;
        unsigned char *buf=malloc(2*width);
        if(!buf)return -ENOMEM;
        int ok=fgetxattr(a,k,buf,width)==n&&fgetxattr(b,k,buf+width,width)==n&&
            !memcmp(buf,buf+width,n);
        free(buf);
        if(!ok)return -EOPNOTSUPP;
    }
    return 0;
}
static int ad_log(struct ad_record *r){
    if(unlinkat(statefd,"publish.new",0)&&errno!=ENOENT)return -errno;
    int fd=openat(statefd,"publish.new",O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW|O_CLOEXEC,0600);
    if(fd<0)return -errno;
    int ok=put_record(fd,r,sizeof *r);
    if(close(fd)||!ok)return -EIO;
    if(syscall(SYS_renameat2,statefd,"publish.new",statefd,"publish",
               r->committed?0:RENAME_NOREPLACE)||fsync(statefd))return -EIO;
    return 0;
}

#ifdef MINI_TEST_FAULTS
static void ad_cut(const char *where){
    const char *at=getenv("CUT_PAIR");
    if(at&&!strcmp(where,at))_exit(95);
}
#else
#define ad_cut(where) ((void)0)
#endif

// Called before mounting. Validate the entire pair before changing either
// name. Both states can be replayed again after another interrupted recovery.
static int ad_recover(int logfd){
    struct ad_record r;
    char side[PATH_MAX];
    if(!get_record(logfd,&r,sizeof r)||r.magic!=AD_RECORD||r.committed>1||
       r.id[64]||strcmp(binding,r.id)||r.path[PATH_MAX-1]||!valid_path(r.path)||
       ad_side(r.path,side)||only||!intact())return -ESTALE;
    const char *paths[2]={r.path,side};
    int have[2],dest[2],scratch[2];
    if(r.part[0].target==r.part[1].target||r.part[0].source==r.part[1].source)return -ESTALE;
    for(int i=0;i<2;i++){
        struct ad_member *m=&r.part[i];
        if(m->temp[63]||strncmp(m->temp,".tierfs-",8)||strlen(m->temp)!=24||
           strspn(m->temp+8,"0123456789abcdef")!=16)return -ESTALE;
        struct stat s,t,v;
        int hs=inspect(hot,paths[i],&s),ds=inspect(cold,paths[i],&t);
        if((hs&&hs!=-ENOENT)||(ds&&ds!=-ENOENT))return -ESTALE;
        have[i]=!hs;dest[i]=!ds;
        scratch[i]=!fstatat(cold,m->temp,&v,AT_SYMLINK_NOFOLLOW);
        if(!scratch[i]&&errno!=ENOENT)return -ESTALE;
        if(scratch[i]&&(!S_ISREG(v.st_mode)||v.st_ino!=m->target||
                       v.st_nlink!=(unsigned)(1+dest[i])))return -ESTALE;
        if(have[i]&&(!ad_matches(m,&s,m->source)||s.st_nlink!=1))return -ESTALE;
        if(dest[i]&&(!ad_matches(m,&t,m->target)||t.st_nlink!=(unsigned)(1+scratch[i])))return -ESTALE;
        if(r.committed?!dest[i]:(!have[i]||(dest[i]&&!scratch[i])))return -ESTALE;
        if(!dest[i])continue;
        int a=have[i]?file_at(hot,paths[i],O_RDONLY,0,0):-1;
        int b=file_at(cold,paths[i],O_RDONLY,0,0);
        uint32_t sum=0;
        int rc=(b<0||(have[i]&&a<0))?-EIO:
               checked_blocks(a,b,t.st_size,1,0,&sum,NULL);
        if(!rc&&a>=0)rc=ad_attrs(a,b);
        if(!rc&&r.committed&&sum!=m->crc)rc=-EIO;
        if(a>=0)close(a);
        if(b>=0)close(b);
        if(rc)return rc;
    }
    if(!intact())return -ESTALE;
    for(int i=0;i<2;i++){
        if(!(r.committed?have[i]:dest[i]))continue;
        int d=parent_fd(r.committed?hot:cold,paths[i],0);
        if(d<0)return d;
        struct stat s;
        struct ad_member *m=&r.part[i];
        int ok=!fstatat(d,leaf(paths[i]),&s,AT_SYMLINK_NOFOLLOW)&&
               ad_matches(m,&s,r.committed?m->source:m->target)&&
               intact()&&!unlinkat(d,leaf(paths[i]),0)&&!fsync(d);
        close(d);
        if(!ok)return -EIO;
        if(!i)ad_cut("replay");
    }
    // A previous pass may have been interrupted between unlink and
    // fsync. Re-sync that parent even if both entries are already gone.
    int parent=parent_fd(r.committed?hot:cold,r.path,0);
    if(parent>=0){
        int rc=fsync(parent);close(parent);
        if(rc)return -EIO;
    }else if(r.committed||parent!=-ENOENT)return -ESTALE;
    for(int i=0;i<2;i++)if(scratch[i]){
        struct stat s;
        if(!intact()||fstatat(cold,r.part[i].temp,&s,AT_SYMLINK_NOFOLLOW)||
           s.st_ino!=r.part[i].target||unlinkat(cold,r.part[i].temp,0))return -EIO;
    }
    if(fsync(cold))return -EIO;
    return clear_publish();
}

static int ad_move(const char *p){
    struct ad_record r={.magic=AD_RECORD};
    struct stat st[2],s;
    int src[2]={-1,-1},tmp[2]={-1,-1};
    int h=-1,d=-1,logged=0,keep=0;
    char side[PATH_MAX];
    int rc=ad_side(p,side);
    if(rc)return rc;
    const char *paths[2]={p,side};
    strcpy(r.id,binding);strcpy(r.path,p);
    READ_LOCK();
    for(int i=0;i<2;i++){
        rc=inspect(hot,paths[i],st+i);
        if(rc){if(i&&rc==-ENOENT)rc=-EMLINK;break;}
        if((rc=eligible(st+i))||(rc=ready_item(paths[i],st+i)))break;
        src[i]=file_at(hot,paths[i],O_RDONLY,0,0);
        if(src[i]<0){rc=src[i];break;}
        if(fstat(src[i],&s)){rc=-EIO;break;}
        if(!unchanged(&st[i],&s)){rc=-EAGAIN;break;}
        struct ad_member *m=&r.part[i];
        m->source=s.st_ino;m->size=s.st_size;m->sec=s.st_mtim.tv_sec;
        m->nsec=s.st_mtim.tv_nsec;m->uid=s.st_uid;m->gid=s.st_gid;m->mode=s.st_mode;
    }
    UNLOCK();
    if(rc)goto done;
    int format=ad_format(src[1],r.part[1].size);
    if(format<=0){rc=format?format:-EMLINK;goto done;}
    struct statvfs space;
    if(fstatvfs(cold,&space)){rc=-errno;goto done;}
    uint64_t available=(uint64_t)space.f_bavail*space.f_frsize;
    if(available<cold_reserve||available-cold_reserve<r.part[0].size||
       available-cold_reserve-r.part[0].size<r.part[1].size){rc=-ENOSPC;goto done;}
    for(int i=0;i<2;i++){
        struct ad_member *m=&r.part[i];
        uint64_t nonce;
        if(getrandom(&nonce,sizeof nonce,0)!=sizeof nonce){rc=-EIO;goto done;}
        snprintf(m->temp,sizeof m->temp,".tierfs-%016llx",(unsigned long long)nonce);
        tmp[i]=openat(cold,m->temp,O_CREAT|O_EXCL|O_RDWR|O_NOFOLLOW|O_CLOEXEC,0600);
        if(tmp[i]<0){rc=-errno;goto done;}
        if(fstat(tmp[i],&s)){rc=-EIO;goto done;}
        m->target=s.st_ino;
    }
    if(fsync(cold)||(rc=ad_log(&r))){rc=-EIO;SEAL();goto done;}
    logged=1;
    ad_cut("intent");
    for(int i=0;i<2;i++){
        struct ad_member *m=&r.part[i];
        if((rc=transfer_blocks(src[i],tmp[i],&st[i],0,NULL)))goto done;
        if(fstat(src[i],&s)){rc=-EIO;goto done;}
        if(!unchanged(&st[i],&s)){rc=-EAGAIN;goto done;}
        if((rc=mirror_meta(src[i],tmp[i]))||(rc=ad_attrs(src[i],tmp[i])))goto done;
        struct timespec times[2]={st[i].st_atim,st[i].st_mtim};
        if(futimens(tmp[i],times)||fsync(tmp[i])||fstat(tmp[i],&s)||
           !ad_matches(m,&s,m->target)||s.st_nlink!=1){rc=-EIO;goto done;}
        if((rc=transfer_blocks(src[i],tmp[i],&st[i],1,&m->crc)))goto done;
        ad_cut(i?"verified":"data");
    }
    WRITE_LOCK();
    for(int i=0;i<2;i++)if((rc=ready_item(paths[i],st+i)))goto unlock;
    h=parent_fd(hot,p,0);d=parent_fd(cold,p,1);
    if(h<0||d<0){rc=h<0?h:d;goto unlock;}
    for(int i=0;i<2;i++){
        struct ad_member *m=&r.part[i];
        if(fstatat(cold,m->temp,&s,AT_SYMLINK_NOFOLLOW)||!ad_matches(m,&s,m->target)||
           s.st_nlink!=1){rc=-ESTALE;goto unlock;}
    }
    keep=1;invalidate();
    for(int i=0;i<2;i++){
        if(!intact()||linkat(cold,r.part[i].temp,d,leaf(paths[i]),0)){rc=-EIO;goto unlock;}
        ad_cut(i?"links":"link");
    }
    if(fsync(d)){rc=-EIO;goto unlock;}
    for(int i=0;i<2;i++){
        if(fstatat(h,leaf(paths[i]),&s,AT_SYMLINK_NOFOLLOW)||!unchanged(st+i,&s)||
           fstatat(d,leaf(paths[i]),&s,AT_SYMLINK_NOFOLLOW)||
           !ad_matches(&r.part[i],&s,r.part[i].target)||s.st_nlink!=2){rc=-EIO;goto unlock;}
    }
    r.committed=1;
    if(!intact()||ad_log(&r)){rc=-EIO;goto unlock;}
    ad_cut("commit");
    for(int i=0;i<2;i++){
        if(!intact()||fstatat(h,leaf(paths[i]),&s,AT_SYMLINK_NOFOLLOW)||
           !unchanged(st+i,&s)||unlinkat(h,leaf(paths[i]),0)){rc=-EIO;goto unlock;}
        ad_cut(i?"sources":"source");
    }
    if(fsync(h)){rc=-EIO;goto unlock;}
    for(int i=0;i<2;i++){
        if(unlinkat(cold,r.part[i].temp,0)){rc=-EIO;goto unlock;}
        ad_cut(i?"clean":"cleanup");
    }
    if(fsync(cold)||clear_publish())rc=-EIO;
unlock:
    if(keep&&rc)SEAL();
    UNLOCK();
done:
    if(h>=0)close(h);
    if(d>=0)close(d);
    for(int i=0;i<2;i++){
        if(src[i]>=0)close(src[i]);
        if(tmp[i]<0)continue;
        if(!keep){
            if(fstatat(cold,r.part[i].temp,&s,AT_SYMLINK_NOFOLLOW)||s.st_nlink!=1||
               s.st_ino!=r.part[i].target||unlinkat(cold,r.part[i].temp,0)){
                SEAL();rc=-EIO;
            }
        }
        close(tmp[i]);
    }
    if(!keep&&logged&&!atomic_load(&blocked)&&(fsync(cold)||clear_publish())){
        SEAL();rc=-EIO;
    }
    if(!rc){COUNT(t_moves,1);COUNT(t_move_bytes,r.part[0].size+r.part[1].size);}
    return rc;
}
