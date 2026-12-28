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
static int exact_alias(int root,const char *p,const struct stat *st){
    if(!smb_case || !strcmp(p,"/"))return 0;
    const char *n=leaf(p);
    uint64_t id=spelling_id(root,st->st_ino),v=id|hash_name(n,2166136261U);
    atomic_uint_fast64_t *set=spellings[id>>50];
    for(unsigned i=0;i<8;i++)
        if(atomic_load_explicit(set+i,memory_order_relaxed)==v)return 0;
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
        if(ent->d_ino==st->st_ino && case_diff(ent->d_name,n))rc=-ENOENT;
    }
    closedir(d);
    return rc;
}
