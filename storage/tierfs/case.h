// On VirtioFS backed by case-insensitive APFS, rename(A,a) can succeed
// without changing the directory entry. Use one journal for both branches,
// with no replace at either step. Never recover by comparing aliases alone.
#include <sys/random.h>
#define SPELL_MAGIC 0x43415331U
struct spelling_intent {
    uint32_t magic,kind;
    char id[65],src[PATH_MAX],dest[PATH_MAX],temp[64];
    uint64_t parent[2],inode[2];
};
_Static_assert(sizeof(struct spelling_intent)+8<16384,"case journal size");
static int named_state(int parent,const struct spelling_intent *r,int layer){
    struct stat s;
    if(fstat(parent,&s)||s.st_ino!=r->parent[layer])return -ESTALE;
    const char *names[]={leaf(r->src),r->temp,leaf(r->dest)};
    int fd=dirfd_at(parent,".");
    if(fd<0)return -errno;
    DIR *ds=fdopendir(fd);
    if(!ds){int e=errno;close(fd);return -e;}
    int which=-1;
    for(;;){
        errno=0;
        struct dirent *ent=readdir(ds);
        if(!ent){if(errno)which=-ESTALE;break;}
        int n;
        for(n=0;n<3;n++)if(!strcmp(ent->d_name,names[n]))break;
        if(n==3)continue;
        if(which!=-1 || fstatat(parent,names[n],&s,AT_SYMLINK_NOFOLLOW) ||
           s.st_ino!=r->inode[layer] || (s.st_mode&S_IFMT)!=r->kind ||
           (r->kind==S_IFREG && s.st_nlink!=1)){which=-ESTALE;break;}
        which=n;
    }
    closedir(ds);
    return which<0?-ESTALE:which;
}
static int case_apply(const struct spelling_intent *r,int replaying){
    int p[2]={-1,-1},phase[2]={0},rc=0;
    if(!intact())return -ESTALE;
    for(int i=0;i<2;i++){
        int root=i?cold:hot;
        if(!r->inode[i]){
            struct stat tmp;
            if(inspect(root,r->src,&tmp)!=-ENOENT||inspect(root,r->dest,&tmp)!=-ENOENT){
                rc=-ESTALE;goto done;
            }
            continue;
        }
        p[i]=parent_fd(root,r->src,0);
        if(p[i]<0){rc=p[i];goto done;}
        phase[i]=named_state(p[i],r,i);
        if(phase[i]<0||(!replaying&&phase[i]!=0)){rc=-ESTALE;goto done;}
    }
    if(!replaying){
        rc=save_intent(r,sizeof *r);
        if(rc){SEAL();goto done;}
    }
    const char *names[]={leaf(r->src),r->temp,leaf(r->dest)};
    for(int i=0;i<2;i++)if(p[i]>=0){
        for(int step=phase[i];step<2;step++){
            struct stat s;
            if(!intact()||fstatat(p[i],names[step],&s,AT_SYMLINK_NOFOLLOW)||
               s.st_ino!=r->inode[i] || (s.st_mode&S_IFMT)!=r->kind ||
               syscall(SYS_renameat2,p[i],names[step],p[i],names[step+1],RENAME_NOREPLACE)||
               fsync(p[i])){rc=-EIO;goto seal;}
#ifdef MINI_TEST_FAULTS
            if(getenv("CUT_CASE") && atoi(getenv("CUT_CASE"))==2*i+step+1)_exit(96);
#endif
        }
        if(named_state(p[i],r,i)!=2||fsync(p[i])){rc=-EIO;goto seal;}
        remember_spelling(i?cold:hot,r->inode[i],names[2]);
    }
    if(!intact()||clear_intent()){rc=-EIO;goto seal;}
    goto done;
seal:
    SEAL();
done:
    for(int i=0;i<2;i++)if(p[i]>=0)close(p[i]);
    return rc;
}
static int replay_case(int fd){
    struct spelling_intent r;
    struct stat file;
    if(fstat(fd,&file)||file.st_size!=sizeof r+8||!get_record(fd,&r,sizeof r)||r.magic!=SPELL_MAGIC||
       r.id[64]||strcmp(r.id,binding)||r.src[PATH_MAX-1]||r.dest[PATH_MAX-1]||
       !valid_path(r.src)||!valid_path(r.dest)||!same_parent(r.src,r.dest)||
       !case_diff(leaf(r.src),leaf(r.dest))||r.temp[63]||strlen(r.temp)!=29||
       strncmp(r.temp,".tierfs-case-",13)||strspn(r.temp+13,"0123456789abcdef")!=16||
       (r.kind!=S_IFDIR&&r.kind!=S_IFREG)||(!r.inode[0]&&!r.inode[1])||
       (r.inode[0]&&r.inode[1]&&r.kind!=S_IFDIR))return -ESTALE;
    return case_apply(&r,1);
}
// Different byte spellings of a parent may still designate the same
// APFS directory. Verify identity on *every* populated layer before
// choosing a same-directory transaction. Never infer it by folding text.
static int equivalent_parents(const char *a,const char *b,int has_hot,int has_cold){
    if(same_parent(a,b))return 1;
    for(int i=0;i<2;i++){
        if(!(i?has_cold:has_hot))continue;
        int root=i?cold:hot;
        int x=parent_fd(root,a,0);
        if(x<0)return x;
        int y=parent_fd(root,b,0);
        if(y<0){close(x);return y==-ENOENT?0:y;}
        struct stat s,t;
        int rc=(fstat(x,&s)||fstat(y,&t))?-errno:
            (s.st_dev==t.st_dev&&s.st_ino==t.st_ino);
        close(x);close(y);
        if(rc!=1)return rc;
    }
    return 1;
}
static int change_case(const char *a,const char *b,const struct stat *left,const struct stat *right){
    struct spelling_intent r={.magic=SPELL_MAGIC};
    const struct stat *src[2]={left,right};
    uint64_t nonce;
    if(getrandom(&nonce,sizeof nonce,0)!=sizeof nonce)return -EIO;
    snprintf(r.temp,sizeof r.temp,".tierfs-case-%016llx",(unsigned long long)nonce);
    strcpy(r.id,binding);strcpy(r.src,a);
    // case_diff guarantees equal-length leaves. Store one parent spelling
    // so recovery cannot be redirected by a different ancestor spelling.
    strcpy(r.dest,a);
    strcpy(r.dest+(leaf(a)-a),leaf(b));
    for(int i=0;i<2;i++){
        int root=i?cold:hot;
        struct stat s;
        int rc=inspect(root,b,&s);
        if(rc && rc!=-ENOENT)return rc;
        if(!rc&&(!src[i]||s.st_dev!=src[i]->st_dev||s.st_ino!=src[i]->st_ino))return -EEXIST;
        if(!src[i])continue;
        if(left&&right&&(!S_ISDIR(left->st_mode)||!S_ISDIR(right->st_mode)))return -EEXIST;
        r.kind=src[i]->st_mode&S_IFMT;
        r.inode[i]=src[i]->st_ino;
        int d=parent_fd(root,a,0);
        if(d<0)return d;
        rc=fstat(d,&s)?-errno:0;close(d);if(rc)return rc;
        r.parent[i]=s.st_ino;
    }
    return case_apply(&r,0);
}
