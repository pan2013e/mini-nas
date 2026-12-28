// Bounded cache for user values and attribute name lists. Exclusive ownership of
// both backing trees is mandatory. No ACLs, mode bits, content or handles.
typedef struct {
    uint64_t rev,until;
    char path[240],key[80],value[128];
    int n;
} XEntry;
static XEntry xmap[2048];
static pthread_mutex_t xlock=PTHREAD_MUTEX_INITIALIZER;
static atomic_uint_fast64_t epoch=1;
static void invalidate(void){atomic_fetch_add(&epoch,1);}
static unsigned hash_name(const char *p,unsigned h){
    while(*p)h=(h^(unsigned char)*p++)*16777619U;
    return h;
}
static uint64_t tick(void){
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC,&t);
    return (uint64_t)t.tv_sec*1000000000+t.tv_nsec;
}
static int get_user(const char*p,const char*k,char*b,size_t n){
    int names=!k;
    if(names)k="";
    XEntry *x=&xmap[hash_name(k,hash_name(p,2166136261U))%2048];
    uint64_t rev=atomic_load(&epoch),now=tick();
    int small=!multi&&(names||!strncmp(k,"user.",5))&&strlen(p)<sizeof x->path&&strlen(k)<sizeof x->key;
    if(small){
        pthread_mutex_lock(&xlock);
        if(x->rev==rev&&x->until>now&&!strcmp(p,x->path)&&!strcmp(k,x->key)){
            int r=x->n;
            if(n&&r>0){
                if((size_t)r>n)r=-ERANGE;
                else memcpy(b,x->value,r);
            }
            pthread_mutex_unlock(&xlock);
            return r;
        }
        pthread_mutex_unlock(&xlock);
    }
    char temp[sizeof x->value];
    char *dest=small&&!n?temp:b;
    size_t room=small&&!n?sizeof temp:n;
    int r;
    // The common SMB directory query asks for a DOS attribute on every
    // child. A checked O_PATH pins the inode without opening its payload.
    // No cached negative beyond the existing namespace epoch/expiry.
    if(small&&room&&!strcmp(k,"user.DOSATTRIB")){
        int ref=meta_open(p,O_PATH);
        if(ref>=0){
            char link[64];
            snprintf(link,sizeof link,"/proc/self/fd/%d",ref);
            r=getxattr(link,k,dest,room);
            int saved=errno;
            close(ref);
            if(r>=0||saved==ENODATA){
                if(r<0)r=-saved;
                goto remember;
            }
        }
    }
    int fd=meta_fd(p,NULL,0);
    if(fd<0)return fd;
    r=names?flistxattr(fd,dest,room):fgetxattr(fd,k,dest,room);
    if(small&&!n&&r<0&&errno==ERANGE){
        room=0;
        r=names?flistxattr(fd,NULL,0):fgetxattr(fd,k,NULL,0);
    }
    if(r<0)r=-errno;
    close(fd);
remember:
    if(small&&(r==-ENODATA||(r>=0&&(size_t)r<=room&&(size_t)r<=sizeof x->value))){
        pthread_mutex_lock(&xlock);
        x->rev=rev;x->until=now+200000000;
        strcpy(x->path,p);strcpy(x->key,k);x->n=r;
        if(r>0)memcpy(x->value,dest,r);
        pthread_mutex_unlock(&xlock);
    }
    return r;
}
