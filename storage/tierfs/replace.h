// Cross-layer replacement. The new inode stays on its own volume. During
// publication the namespace write lock hides the two names for the same path.
// Replaying never picks a winner by mtime or follows a user-supplied link.
struct replacement {
    char id[65],from[PATH_MAX],to[PATH_MAX];
    uint64_t layer,src,dst,bytes;
    int64_t seconds,nanos;
};
static int clear_replace(void){
    if(unlinkat(statefd,"replace",0)||fsync(statefd))return -EIO;
    return 0;
}
static int save_replace(struct replacement *r){
    if(unlinkat(statefd,"replace.new",0)&&errno!=ENOENT)return -errno;
    int f=openat(statefd,"replace.new",O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW,0600);
    if(f<0)return -errno;
    int rc=put_record(f,r,sizeof *r)?0:-EIO;
    if(close(f))rc=-EIO;
    if(rc)return rc;
    if(syscall(SYS_renameat2,statefd,"replace.new",statefd,"replace",RENAME_NOREPLACE)
        ||fsync(statefd))return stop_view();
    return 0;
}
static int ordinary(const struct stat *s,uint64_t ino){
    return S_ISREG(s->st_mode)&&s->st_nlink==1&&s->st_ino==ino;
}
static int whole(int layer,uint64_t ino){
    char item[80];struct stat st;
    for(int legacy=0;legacy<2;legacy++){
        if(legacy)snprintf(item,sizeof item,"incomplete-%llu",(unsigned long long)ino);
        else snprintf(item,sizeof item,"incomplete-%d-%llu",layer,(unsigned long long)ino);
        if(!fstatat(statefd,item,&st,AT_SYMLINK_NOFOLLOW)||errno!=ENOENT)return 0;
    }
    return 1;
}
static int published_file(struct replacement *r,struct stat *s){
    return ordinary(s,r->src)&&s->st_size==(off_t)r->bytes&&
        s->st_mtim.tv_sec==r->seconds&&s->st_mtim.tv_nsec==r->nanos&&whole(r->layer,r->src);
}
static int finish_replace(struct replacement *r,struct pair *p,int victim){
    struct stat s;
    if(flush_pair(p)||!intact()||
       fstatat(p->to,p->dst,&s,AT_SYMLINK_NOFOLLOW)||!published_file(r,&s))return -EIO;
#ifdef MINI_TEST_FAULTS
    if(getenv("CUT_REPLACE_SYNC"))_exit(93);
#endif
    if(!fstatat(victim,p->dst,&s,AT_SYMLINK_NOFOLLOW)){
        if(!ordinary(&s,r->dst)||unlinkat(victim,p->dst,0))return -EIO;
    }else if(errno!=ENOENT)return -errno;
#ifdef MINI_TEST_FAULTS
    if(getenv("CUT_REPLACE_UNLINK"))_exit(94);
#endif
    if(fsync(victim)||!intact())return -EIO;
    return clear_replace();
}
static int recover_replace(void){
    int f=openat(statefd,"replace",O_RDONLY|O_NONBLOCK|O_NOFOLLOW);
    if(f<0)return errno==ENOENT?0:-errno;
    struct replacement r;struct stat s;
    int ok=!fstat(f,&s)&&S_ISREG(s.st_mode)&&s.st_nlink==1&&
           s.st_size==sizeof r+8&&get_record(f,&r,sizeof r);
    close(f);
    if(!ok||only||multi||r.layer>1||r.id[64]||strcmp(binding,r.id)||
       r.from[PATH_MAX-1]||r.to[PATH_MAX-1]||!valid_path(r.from)||!valid_path(r.to)||
       !strcmp(r.from,r.to)||!intact())return -ESTALE;
    int root=r.layer?cold:hot,other=r.layer?hot:cold;
    if(inspect(other,r.from,&s)!=-ENOENT)return -ESTALE;
    struct pair p={-1,-1,NULL,NULL};
    int rc=pair_open(&p,root,r.from,r.to,0);
    int victim=parent_fd(other,r.to,0);
    if(!rc&&victim>=0){
        struct stat a,b,t;
        int src=inspect(root,r.from,&a),dst=inspect(root,r.to,&b),old=inspect(other,r.to,&t);
        rc=-ESTALE;
        if(!src&&dst==-ENOENT&&!old&&ordinary(&a,r.src)&&ordinary(&t,r.dst)){
            // No rename took place. Preserve both original names.
            if(!flush_pair(&p))rc=clear_replace();
        }else if(src==-ENOENT&&!dst&&published_file(&r,&b)&&
                 (old==-ENOENT||(!old&&ordinary(&t,r.dst)))){
            rc=finish_replace(&r,&p,victim);
        }
    }else rc=-ESTALE;
    if(victim>=0)close(victim);
    close_pair(&p);return rc;
}
static int replace_file(int root,const char *a,const char *b,unsigned flags,
                        const struct stat *src,const struct stat *target){
    if(flags&RENAME_NOREPLACE)return -EEXIST;
    if(!S_ISREG(src->st_mode))return S_ISDIR(target->st_mode)?-ENOTEMPTY:-ENOTDIR;
    if(!S_ISREG(target->st_mode))return -EISDIR;
    if(only||multi||src->st_nlink!=1||target->st_nlink!=1)return -EOPNOTSUPP;
    int other=root==hot?cold:hot;
    struct stat s;
    if(inspect(root,b,&s)!=-ENOENT)return -EEXIST;
    if(!whole(root==cold,src->st_ino))return -EIO;
    struct pair p={-1,-1,NULL,NULL};
    int f=-1,victim=-1,rc=pair_open(&p,root,a,b,1);
    if(rc)goto end;
    victim=parent_fd(other,b,0);
    if(victim<0){rc=victim;goto end;}
    f=openat(p.from,p.src,O_RDONLY|O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC);
    if(f<0){rc=-errno;goto end;}
    rc=-EIO;
    if(fsync(f)||fstat(f,&s)||!ordinary(&s,src->st_ino)||fsync(p.from))goto end;
    struct replacement r={.layer=root==cold,.src=s.st_ino,.dst=target->st_ino,
        .bytes=s.st_size,.seconds=s.st_mtim.tv_sec,.nanos=s.st_mtim.tv_nsec};
    strcpy(r.id,binding);strcpy(r.from,a);strcpy(r.to,b);
    if(!intact()||fstatat(victim,p.dst,&s,AT_SYMLINK_NOFOLLOW)||!ordinary(&s,r.dst))goto end;
    if((rc=save_replace(&r)))goto end;
#ifdef MINI_TEST_FAULTS
    if(getenv("CUT_REPLACE_INTENT"))_exit(91);
#endif
    if(!intact()){rc=stop_view();goto end;}
    rc=move_dir(&p,0);
    if(rc){
        if(rc==-EIO||rc==-ESTALE||clear_replace())rc=stop_view();
        goto end;
    }
#ifdef MINI_TEST_FAULTS
    if(getenv("CUT_REPLACE_RENAME"))_exit(92);
#endif
    if(finish_replace(&r,&p,victim))rc=stop_view();
end:
    if(f>=0)close(f);
    if(victim>=0)close(victim);
    close_pair(&p);return rc;
}
