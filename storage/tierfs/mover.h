// Private state and one serialized worker per mount. Never write through
// the FUSE mount itself while holding the namespace lock.
#define BUF (512*1024)
static int unchanged(struct stat *a,struct stat *b){
    return a->st_dev==b->st_dev && a->st_ino==b->st_ino && a->st_size==b->st_size &&
        a->st_mtim.tv_sec==b->st_mtim.tv_sec && a->st_mtim.tv_nsec==b->st_mtim.tv_nsec &&
        a->st_ctim.tv_sec==b->st_ctim.tv_sec && a->st_ctim.tv_nsec==b->st_ctim.tv_nsec &&
        b->st_nlink==1;
}
static int paired(int d,const char *p){
    const char *n=leaf(p);
    if(!strncmp(n,"._",2))return 1;
    char side[PATH_MAX];
    if(snprintf(side,sizeof side,"%.*s._%s",(int)(n-p),p,n)>=(int)sizeof side)return 1;
    struct stat st;
    return inspect(d,side,&st)!=-ENOENT;
}
// Only a clean EOF on a live, pinned source can be a concurrent truncate.
// Never downgrade failed reads, short destination data or replay mismatches.
static int early_eof(int fd,off_t pos,const struct stat *source){
    struct stat now;
    if(!source||fstat(fd,&now)||!S_ISREG(now.st_mode)||
       now.st_dev!=source->st_dev||now.st_ino!=source->st_ino||
       now.st_size>=source->st_size||now.st_size>pos)return -EIO;
    return intact()?-EAGAIN:-ESTALE;
}

static int exact_io(int fd,char *buf,size_t len,off_t pos,int writing,const struct stat *source){
    while(len){
        ssize_t n=writing?pwrite(fd,buf,len,pos):pread(fd,buf,len,pos);
        if(n<0&&errno==EINTR)continue;
        if(n<0)return -errno;
        if(!n)return writing?-EIO:early_eof(fd,pos,source);
        len-=n;buf+=n;pos+=n;
    }
    return 0;
}
// In addition to the mandatory byte comparison, retain a content check
// for replay after one of the two source names has been removed.
static int checked_blocks(int src,int dst,off_t size,int compare,int cap,uint32_t *sum,const struct stat *source){
    uint32_t crc=~0U,table[256];
    if(sum){
        for(unsigned i=0;i<256;i++){
            uint32_t v=i;
            for(int j=0;j<8;j++)v=(v>>1)^(0xedb88320U&-(v&1));
            table[i]=v;
        }
    }
    char *a=malloc(BUF),*b=malloc(BUF);
    if(!a||!b){free(a);free(b);return -ENOMEM;}
    int rc=0;
    // Preserve holes. Only fresh, private staging files may be extended.
    if(src<0&&(!compare||!sum)){rc=-EINVAL;goto end_copy;}
    if(!compare&&ftruncate(dst,size)){rc=-errno;goto end_copy;}
    for(off_t pos=0;pos<size;){
        if(atomic_load(&quitting)){rc=-ECANCELED;break;}
        if(atomic_load(&blocked)){rc=-EIO;break;}
        size_t chunk=(size-pos)>BUF?BUF:(size_t)(size-pos);
        uint64_t started=tick();
        if(src>=0&&(rc=exact_io(src,a,chunk,pos,0,source)))break;
        if(compare){
            if(exact_io(dst,b,chunk,pos,0,NULL)||(src>=0&&memcmp(a,b,chunk))){rc=-EIO;break;}
            if(sum)for(size_t i=0;i<chunk;i++)crc=table[(crc^(unsigned char)b[i])&255]^(crc>>8);
        }else{
            // Keep the full second pass even for holes. Zero pages in
            // already allocated files are safe to leave unallocated too.
            static const unsigned char zero[4096];
            size_t start=0;
            while(start<chunk){
                size_t left=chunk-start;
                size_t page=left>sizeof zero?sizeof zero:left;
                if(!memcmp(a+start,zero,page)){start+=page;continue;}
                size_t until=start+page;
                while(until<chunk){
                    size_t tail=chunk-until;
                    size_t more=tail>sizeof zero?sizeof zero:tail;
                    if(!memcmp(a+until,zero,more))break;
                    until+=more;
                }
                if((rc=exact_io(dst,a+start,until-start,pos+start,1,NULL)))goto end_copy;
                start=until;
            }

        }
        pos+=chunk;
#ifdef MINI_TEST_FAULTS
        if(!compare&&cap&&getenv("CUT_COPY"))kill(getpid(),SIGKILL);
#endif
        if(cap&&rate){
            uint64_t due=started+(uint64_t)chunk*1000000000ULL/(rate*1048576ULL);
            uint64_t now=tick();
            if(due>now)usleep((useconds_t)((due-now)/1000));
        }
    }
end_copy:
    if(sum&&!rc)*sum=~crc;
    free(a);free(b);return rc;
}
static int transfer_blocks(int src,int dst,const struct stat *source,int compare,uint32_t *sum){
    return checked_blocks(src,dst,source->st_size,compare,1,sum,source);
}
struct publish {
    char id[65],path[PATH_MAX],temp[64];
    uint64_t source,target;
};
static int save_publish(struct publish *r){
    int f=openat(statefd,"publish.new",O_CREAT|O_TRUNC|O_WRONLY|O_NOFOLLOW,0600);
    if(f<0)return -errno;
    int e=(put_record(f,r,sizeof *r))?0:-EIO;
    close(f);
    if(!e&&syscall(SYS_renameat2,statefd,"publish.new",statefd,"publish",RENAME_NOREPLACE))e=-errno;
    if(!e&&fsync(statefd))e=-errno;
    return e;
}
static int clear_publish(void){
    if(unlinkat(statefd,"publish",0)||fsync(statefd))return -errno;
    return 0;
}
static int ready_item(const char *p,struct stat *st){
    struct stat cur,other;
    if(!intact())return -ESTALE;
    int status=inspect(hot,p,&cur);
    if(status)return status==-ENOENT?-EAGAIN:status;
    if(!unchanged(st,&cur))return -EAGAIN;
    if(busy(st))return -EBUSY;
    status=inspect(cold,p,&other);
    if(status!=-ENOENT)return status?status:-EEXIST;
    char failed[80];
    for(int legacy=0;legacy<=1;legacy++){
        snprintf(failed,sizeof failed,legacy?"incomplete-%llu":"incomplete-0-%llu",
                 (unsigned long long)st->st_ino);
        if(!fstatat(statefd,failed,&other,AT_SYMLINK_NOFOLLOW))return -ENODATA;
        if(errno!=ENOENT)return -EIO;
    }
    snprintf(failed,sizeof failed,"interrupted-0-%llu",(unsigned long long)st->st_ino);
    if(!fstatat(statefd,failed,&other,AT_SYMLINK_NOFOLLOW)){
        if(!S_ISREG(other.st_mode)||other.st_nlink!=1)return -EIO;
        if(difftime(time(NULL),other.st_mtime)<UPLOAD_GRACE)return -EINPROGRESS;
    }else if(errno!=ENOENT)return -EIO;
    return 0;
}

static int ready_file(const char *p,struct stat *st){
    int rc=ready_item(p,st);
    if(rc)return rc;
    return paired(hot,p)||paired(cold,p)?-EMLINK:0;
}

static int eligible(const struct stat *st){
    int e=0;
    if(!S_ISREG(st->st_mode)||st->st_mode&07000||st->st_nlink!=1)return -EPERM;
    if(settle){
        struct timespec now;
        if(clock_gettime(CLOCK_REALTIME,&now))e=-errno;
        else if(now.tv_sec-st->st_mtime<(time_t)settle || now.tv_sec-st->st_ctime<(time_t)settle ||
                (now.tv_sec-st->st_mtime==(time_t)settle&&now.tv_nsec<st->st_mtim.tv_nsec) ||
                (now.tv_sec-st->st_ctime==(time_t)settle&&now.tv_nsec<st->st_ctim.tv_nsec))e=-EAGAIN;
    }
    return e;
}

#include "appledouble.h"

// No other writer allowed before remount. A proven extra hard link can
// safely be withdrawn. No unverified sole copy is discarded.
static int recover_copy(void){
    int f=openat(statefd,"publish",O_RDONLY|O_NOFOLLOW|O_NONBLOCK);
    if(f<0)return errno==ENOENT?0:-errno;
    struct publish r;
    struct stat j;
    if(fstat(f,&j)||!S_ISREG(j.st_mode)||j.st_nlink!=1){close(f);return -ESTALE;}
    if(j.st_size==sizeof(struct ad_record)+8){
        int status=ad_recover(f);
        close(f);return status;
    }
    int ok=j.st_size==sizeof r+8&&
           get_record(f,&r,sizeof r);
    close(f);
    if(!ok||r.id[64]||strcmp(binding,r.id)||r.path[PATH_MAX-1]||
       !valid_path(r.path)||r.temp[63]||strncmp(r.temp,".tierfs-",8)||strchr(r.temp,'/'))return -ESTALE;
    struct stat a,b,t;
    int h=inspect(hot,r.path,&a),d=inspect(cold,r.path,&b);
    if((h&&h!=-ENOENT)||(d&&d!=-ENOENT)||(h&&d))return -ESTALE;
    if(!h&&(!S_ISREG(a.st_mode)||a.st_ino!=r.source))return -ESTALE;
    if(!d&&(!S_ISREG(b.st_mode)||b.st_ino!=r.target))return -ESTALE;
    if(fstatat(cold,r.temp,&t,AT_SYMLINK_NOFOLLOW)){
        if(errno!=ENOENT||(!h&&!d))return -ESTALE;
        return clear_publish();
    }
    if(t.st_ino!=r.target||!S_ISREG(t.st_mode))return -ESTALE;
    if(!h&&d&&t.st_nlink!=1)return -ESTALE;
    if(h&&!d&&t.st_nlink!=2)return -ESTALE;
    if(!h&&!d){
        if(a.st_size!=b.st_size||t.st_nlink!=2)return -ESTALE;
        int s=file_at(hot,r.path,O_RDONLY,0,0),o=file_at(cold,r.path,O_RDONLY,0,0);
        int e=(s<0||o<0)?-EIO:checked_blocks(s,o,a.st_size,1,0,NULL,NULL);
        if(s>=0)close(s);
        if(o>=0)close(o);
        if(e)return e;
        int parent=parent_fd(cold,r.path,0);
        if(parent<0)return parent;
        if(unlinkat(parent,leaf(r.path),0)||fsync(parent))e=-errno;
        close(parent);
        if(e)return e;
    }
    if(unlinkat(cold,r.temp,0)||fsync(cold))return -errno;
    return clear_publish();
}

static int transfer(const char *p){
    if(!valid_path(p))return -EINVAL;
    struct stat st,other,dst;
    struct publish r={0};
    int src=-1,tmp=-1,d=-1,h=-1,e=0,recorded=0;
    READ_LOCK();
    e=inspect(hot,p,&st);
    if(!e)e=eligible(&st);
    if(!e)e=ready_file(p,&st);
    if(!e){
        src=file_at(hot,p,O_RDONLY,0,0);
        if(src<0)e=src;
        else if(fstat(src,&other))e=-EIO;
        else if(!unchanged(&st,&other))e=-EAGAIN;
    }
    UNLOCK();
    if(e==-EMLINK&&strncmp(leaf(p),"._",2)){
        e=ad_move(p);
        if(!e)return 0;
    }
    if(e)goto done;
    struct statvfs space;
    if(fstatvfs(cold,&space)){e=-errno;goto done;}
    if(space.f_bavail*(uint64_t)space.f_frsize < (uint64_t)st.st_size+cold_reserve){e=-ENOSPC;goto done;}
    strcpy(r.id,binding);strcpy(r.path,p);r.source=st.st_ino;
    uint64_t nonce;
    if(getrandom(&nonce,sizeof nonce,0)!=sizeof nonce){e=-EIO;goto done;}
    snprintf(r.temp,sizeof r.temp,".tierfs-%016llx",(unsigned long long)nonce);
    tmp=openat(cold,r.temp,O_CREAT|O_EXCL|O_RDWR|O_NOFOLLOW,0600);
    if(tmp<0){e=-errno;goto done;}
    // Record the exact scratch inode before the first byte of payload.
    if(fstat(tmp,&dst)||fsync(cold)){e=-EIO;goto done;}
    r.target=dst.st_ino;
    if((e=save_publish(&r))){SEAL();goto done;}
    recorded=1;
    if((e=transfer_blocks(src,tmp,&st,0,NULL)))goto done;
    if(fstat(src,&other)){e=-EIO;goto done;}
    if(!unchanged(&st,&other)){e=-EAGAIN;goto done;}
    if((e=mirror_meta(src,tmp)))goto done;
    struct timespec stamp[2]={st.st_atim,st.st_mtim};
    if(futimens(tmp,stamp)||fsync(tmp)||fstat(tmp,&dst)){e=-EIO;goto done;}
    if(dst.st_size!=st.st_size || dst.st_uid!=st.st_uid || dst.st_gid!=st.st_gid ||
        (dst.st_mode&0777)!=(st.st_mode&0777)){e=-EIO;goto done;}
    if((e=transfer_blocks(src,tmp,&st,1,NULL)))goto done;
    WRITE_LOCK();
    if((e=ready_file(p,&st)))goto unlock;
#ifdef TK_USER_AGENT
    if(ioctl(channel,TK_FREEZE)<0){e=-errno;goto unlock;}
    if((e=ready_file(p,&st)))goto unlock;
#endif
    h=parent_fd(hot,p,0);d=parent_fd(cold,p,1);
    if(h<0||d<0){e=h<0?h:d;goto unlock;}
    if(fstatat(cold,r.temp,&other,AT_SYMLINK_NOFOLLOW)||other.st_ino!=r.target){e=-ESTALE;goto unlock;}
    recorded=2; // from here, only recovery may roll back an error
    invalidate();
    if(linkat(cold,r.temp,d,leaf(p),0)||fsync(d)){e=-EIO;SEAL();goto unlock;}
#ifdef MINI_TEST_FAULTS
    if(getenv("CUT_PUBLISH"))_exit(86);
#endif
    if(!intact()||fstatat(h,leaf(p),&other,AT_SYMLINK_NOFOLLOW)||!unchanged(&st,&other)||
       fstatat(d,leaf(p),&other,AT_SYMLINK_NOFOLLOW)||other.st_ino!=r.target||
       unlinkat(h,leaf(p),0)||fsync(h)){e=-EIO;SEAL();goto unlock;}
#ifdef MINI_TEST_FAULTS
    if(getenv("CUT_SOURCE"))kill(getpid(),SIGKILL);
#endif
    if(unlinkat(cold,r.temp,0)||fsync(cold)||clear_publish()){e=-EIO;SEAL();}
unlock:
    UNLOCK();
done:
    if(h>=0)close(h);
    if(d>=0)close(d);
    if(src>=0)close(src);
    if(tmp>=0){
        if(recorded<2){
            struct stat now,held;
            if(fstat(tmp,&held)||fstatat(cold,r.temp,&now,AT_SYMLINK_NOFOLLOW)||
               now.st_ino!=held.st_ino||now.st_dev!=held.st_dev||now.st_nlink!=1||
               unlinkat(cold,r.temp,0)||fsync(cold)||(recorded&&clear_publish())){
                SEAL();e=-EIO;
            }
        }
        close(tmp);
    }
    if(!e){COUNT(t_moves,1);COUNT(t_move_bytes,st.st_size);}
    else if(e==-ECANCELED||e==-EINPROGRESS||e==-EBUSY||e==-EAGAIN||e==-EMLINK||e==-ENODATA||e==-EOPNOTSUPP||e==-E2BIG||e==-ERANGE)COUNT(t_skips,1);
    else COUNT(t_errors,1);
    return e;
}

static int sweep(const char *prefix,int depth){
    if(depth>64||!intact())return -ESTALE;
    int fd=file_at(hot,prefix,O_DIRECTORY|O_RDONLY,0,0);
    if(fd<0)return fd;
    DIR *dir=fdopendir(fd);
    if(!dir){close(fd);return -errno;}
    struct dirent *entry;
    int moved=0;
    while(!atomic_load(&quitting)&&!atomic_load(&blocked)&&(entry=readdir(dir))){
        if(!strcmp(entry->d_name,".")||!strcmp(entry->d_name,".."))continue;
        char p[PATH_MAX];
        if(snprintf(p,sizeof p,"%s/%s",depth?prefix:"",entry->d_name)>=(int)sizeof p)continue;
        struct stat st;
        if(inspect(hot,p,&st))continue;
        if(S_ISDIR(st.st_mode)){int n=sweep(p,depth+1);if(n<0){closedir(dir);return n;}moved+=n;}
        else {
            int n=transfer(p);
            if(!n)moved++;
            if(n==-EIO||n==-ESTALE||n==-ENOSPC||n==-EROFS||atomic_load(&blocked)){
                closedir(dir);return n?n:-EIO;
            }
        }
    }
    closedir(dir);return moved;
}
