// Samba expects Linux case-sensitive lookup and does its own case fallback.
// Only distinguish ASCII case variants. macOS normalization aliases and
// non-ASCII characters must continue to resolve through the lower volume.
static int smb_case;
static int case_diff(const char *a,const char *b){
    int changed=0;
    for(;*a&&*b;a++,b++){
        unsigned x=(unsigned char)*a,y=(unsigned char)*b;
        if(x==y)continue;
        if((x^y)!=32 || (x|32)<'a' || (x|32)>'z')return 0;
        changed=1;
    }
    return changed&&!*a&&!*b;
}
static int same_parent(const char *a,const char *b){
    size_t n=leaf(a)-a;
    return n==(size_t)(leaf(b)-b)&&!memcmp(a,b,n);
}

// A positive spelling hint can only skip an alias check. It never supplies
// a lookup result, a negative answer, or a proof for a namespace mutation.
// Populate a whole directory per miss, and warm it on readdir and create.
// Eight ways prevent two frequently used entries from repeatedly evicting
// each other. Updates run under the namespace lock, including normal saves.
static atomic_uint_fast64_t spellings[16384][8];
static uint64_t spelling_id(int root,ino_t ino){
    uint64_t k=(uint64_t)ino*0x9e3779b97f4a7c15ULL;
    return (k^(root==cold?0xa5a5a5a500000000ULL:0))&0xffffffff00000000ULL;
}
static void remember_spelling(int root,ino_t ino,const char *n){
    if(!smb_case || !ino)return;
    uint64_t id=spelling_id(root,ino),v=id|hash_name(n,2166136261U);
    atomic_uint_fast64_t *set=spellings[id>>50];
    unsigned take=(unsigned)(ino&7);
    for(unsigned i=0;i<8;i++){
        uint64_t old=atomic_load_explicit(set+i,memory_order_relaxed);
        if(old==v)return;
        if(!old || (old>>32)==(id>>32)){take=i;break;}
    }
    atomic_store_explicit(set+take,v,memory_order_relaxed);
}
// A case-insensitive lower FS can return the same inode for two different
// Unicode spellings. Linux still gives those paths distinct positive entries.
// Track only actually observed pairs. This is a short-lived cache invalidation
// hint, never a source of names for writes, removals or permission decisions.
#define ALIAS_LIMIT 512
struct alias_pair {
    uint64_t until;
    dev_t dev;
    ino_t ino;
    char names[];
};
static struct alias_pair *aliases[ALIAS_LIMIT];
static pthread_mutex_t alias_lock=PTHREAD_MUTEX_INITIALIZER;
static atomic_uint_fast64_t alias_until;
static unsigned cursor;

static void note_alias(const char *p,const char *real,const struct stat *s){
    size_t len=strlen(p)+1,prefix=leaf(p)-p,n=prefix+strlen(real)+1;
    if(n>PATH_MAX)return;
    struct alias_pair *pair=malloc(sizeof *pair+len+n);
    if(!pair)return;
    pair->dev=s->st_dev;pair->ino=s->st_ino;
    memcpy(pair->names,p,len);
    memcpy(pair->names+len,p,prefix);
    memcpy(pair->names+len+prefix,real,n-prefix);
    pthread_mutex_lock(&alias_lock);
    pair->until=tick()+2000000000ULL;
    atomic_store(&alias_until,pair->until);
    unsigned slot=cursor;
    for(unsigned i=0;i<ALIAS_LIMIT;i++){
        if(aliases[i]&&!strcmp(aliases[i]->names,p)){slot=i;break;}
    }
    if(slot==cursor)cursor=(cursor+1)%ALIAS_LIMIT;
    free(aliases[slot]);aliases[slot]=pair;
    pthread_mutex_unlock(&alias_lock);
}
static void clear_aliases(void){
    pthread_mutex_lock(&alias_lock);
    for(unsigned i=0;i<ALIAS_LIMIT;i++){free(aliases[i]);aliases[i]=NULL;}
    pthread_mutex_unlock(&alias_lock);
}
// Called after releasing the namespace lock. Never notify about the
// spelling currently being removed by this FUSE request.
static void expire_aliases(const char *path){
    if(!smb_case||tick()>=atomic_load(&alias_until))return;
    struct alias_pair *expired[ALIAS_LIMIT];
    unsigned count=0;
    pthread_mutex_lock(&alias_lock);
    uint64_t now=tick();
    struct alias_pair *match=NULL;
    for(unsigned i=0;i<ALIAS_LIMIT;i++){
        struct alias_pair *q=aliases[i];
        if(!q)continue;
        if(q->until<=now){free(q);aliases[i]=NULL;continue;}
        if(!strcmp(path,q->names)||!strcmp(path,q->names+strlen(q->names)+1))match=q;
    }
    if(match)for(unsigned i=0;i<ALIAS_LIMIT;i++){
        struct alias_pair *q=aliases[i];
        if(q&&q->dev==match->dev&&q->ino==match->ino){
            expired[count++]=q;
            aliases[i]=NULL;
        }
    }
    pthread_mutex_unlock(&alias_lock);
    for(unsigned i=0;i<count;i++){
        struct alias_pair *q=expired[i];
        const char *real=q->names+strlen(q->names)+1;
        if(strcmp(path,q->names))fuse_invalidate_path(fuse_get_context()->fuse,q->names);
        if(strcmp(path,real))fuse_invalidate_path(fuse_get_context()->fuse,real);
        free(q);
    }
}
static int spelling_hit(int root,const char *n,const struct stat *st){
    uint64_t id=spelling_id(root,st->st_ino),v=id|hash_name(n,2166136261U);
    atomic_uint_fast64_t *set=spellings[id>>50];
    for(unsigned i=0;i<8;i++)
        if(atomic_load_explicit(set+i,memory_order_relaxed)==v)return 1;
    return 0;
}
static int exact_alias(int root,const char *p,const struct stat *st){
    if(!smb_case || !strcmp(p,"/"))return 0;
    const char *n=leaf(p);
    if(spelling_hit(root,n,st))return 0;
    int parent=parent_fd(root,p,0);
    if(parent<0)return parent;
    int fresh=dirfd_at(parent,".");int e=errno;close(parent);if(fresh<0)return -e;
    DIR *d=fdopendir(fresh);
    if(!d){e=errno;close(fresh);return -e;}
    int rc=0;
    for(;;){
        errno=0;
        struct dirent *ent=readdir(d);
        if(!ent){if(errno)rc=-errno;break;}
        if(!strcmp(ent->d_name,".")||!strcmp(ent->d_name,".."))continue;
        remember_spelling(root,ent->d_ino,ent->d_name);
        if(ent->d_ino==st->st_ino && strcmp(ent->d_name,n)){
            if(case_diff(ent->d_name,n))rc=-ENOENT;
            else note_alias(p,ent->d_name,st);
        }
    }
    closedir(d);
    return rc;
}
