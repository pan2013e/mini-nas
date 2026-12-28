// One intent per mounted view. The SMB daemon and mover must be quiescent
// for replay. Do not follow any component or replace any destination.
struct intent {
    char id[65],source[PATH_MAX],dest[PATH_MAX];
    uint64_t inode[2];
};
struct pair {
    int from,to;
    const char *src,*dst;
};
static void close_pair(struct pair *p){
    if(p->from>=0)close(p->from);
    if(p->to>=0)close(p->to);
}
static int pair_open(struct pair *pair,int root,const char *from,const char *to,int ensure){
    pair->from=parent_fd(root,from,0);
    if(pair->from<0)return pair->from;
    pair->to=parent_fd(root,to,ensure);
    if(pair->to<0)return pair->to;
    pair->src=leaf(from);
    pair->dst=leaf(to);
    return 0;
}
static int move_dir(struct pair *p,int reverse){
    int a=reverse?p->to:p->from,b=reverse?p->from:p->to;
    if(syscall(SYS_renameat2,a,reverse?p->dst:p->src,b,reverse?p->src:p->dst,RENAME_NOREPLACE))
        return -errno;
    return 0;
}
static int flush_pair(struct pair *p){
    if(fsync(p->to)||fsync(p->from))return -errno;
    return 0;
}
static int flush_work(void){
    int d=dup(statefd);
    if(d<0)return -errno;
    int e=fsync(d)?-errno:0;
    close(d);
    return e;
}
static int clear_intent(void){
    if(unlink(journal))return -errno;
    return flush_work();
}
static int save_intent(const void *r,size_t bytes){
    char tmp[PATH_MAX];
    if(snprintf(tmp,sizeof tmp,"%s.new",journal)>=(int)sizeof tmp)return -EINVAL;
    // An unpublished scratch record has never authorized a rename.
    if(unlink(tmp) && errno!=ENOENT)return -errno;
    int fd=open(tmp,O_CREAT|O_EXCL|O_WRONLY|O_NOFOLLOW,0600);
    if(fd<0)return -errno;
    int e=0;
    if(!put_record(fd,r,bytes))e=-EIO;
    close(fd);
    if(!e && syscall(SYS_renameat2,AT_FDCWD,tmp,AT_FDCWD,journal,RENAME_NOREPLACE))e=-errno;
    if(!e)e=flush_work();
    if(e)unlink(tmp);
    return e;
}
static int entry(int d,const char *n,uint64_t *ino){
    struct stat s;
    if(fstatat(d,n,&s,AT_SYMLINK_NOFOLLOW)==0){
        if(!S_ISDIR(s.st_mode))return -EEXIST;
        *ino=s.st_ino;
        return 1;
    }
    return errno==ENOENT?0:-errno;
}
#ifdef MINI_REPLAY
static int replay_case(int fd);
static int replay(void){
    int fd=open(journal,O_RDONLY|O_NOFOLLOW|O_NONBLOCK);
    if(fd<0)return errno==ENOENT?0:-errno;
    struct intent r;
    struct stat st;
    if(fstat(fd,&st)||!S_ISREG(st.st_mode)||st.st_nlink!=1){close(fd);return -ESTALE;}
    if(st.st_size!=sizeof r+8){
        int rc=replay_case(fd);close(fd);return rc;
    }
    int ok=get_record(fd,&r,sizeof r);
    close(fd);
    if(!ok || r.id[64] || strcmp(r.id,binding) ||
       r.source[PATH_MAX-1] || r.dest[PATH_MAX-1] ||
       !valid_path(r.source) || !valid_path(r.dest))return -EINVAL;
    struct pair p[2]={{-1,-1,NULL,NULL},{-1,-1,NULL,NULL}};
    int rc=0,moved[2]={0,0};
    for(int i=0;i<2;i++){
        rc=pair_open(p+i,i?cold:hot,r.source,r.dest,0);
        if(rc)goto end;
        uint64_t a=0,b=0;
        int old=entry(p[i].from,p[i].src,&a),next=entry(p[i].to,p[i].dst,&b);
        if(old<0||next<0||old+next!=1||(old?a:b)!=r.inode[i]){rc=-ESTALE;goto end;}
        moved[i]=next;
    }
    // Both old means no change. A partially applied rename is completed.
    if(moved[0]!=moved[1]) {
        rc=move_dir(&p[moved[0]?1:0],0);
        if(rc)goto end;
    }
    if(!(rc=flush_pair(p)) && !(rc=flush_pair(p+1)))rc=clear_intent();
end:
    close_pair(p);close_pair(p+1);
    return rc;
}
#endif
static int stop_view(void){
    atomic_store(&blocked,1);revoke_lease();
    if(latch>=0)(void)ftruncate(latch,64);
    return -EIO;
}
static int split_rename(const char *from,const char *to,unsigned flags){
    if(flags&~RENAME_NOREPLACE)return -EOPNOTSUPP;
    if(!valid_path(from)||!valid_path(to))return -EINVAL;
    if(!strcmp(from,to))return flags?-EEXIST:0;
    size_t n=strlen(from);
    if(!strncmp(from,to,n)&&to[n]=='/')return -EINVAL;
    struct intent r={0};
    strcpy(r.id,binding);strcpy(r.source,from);strcpy(r.dest,to);
    struct pair p[2]={{-1,-1,NULL,NULL},{-1,-1,NULL,NULL}};
    int rc=0;
    for(int i=0;i<2;i++){
        rc=pair_open(p+i,i?cold:hot,from,to,1);
        if(rc)goto end;
        if(entry(p[i].from,p[i].src,&r.inode[i])!=1){rc=-EIO;goto end;}
        uint64_t dummy=0;
        if(entry(p[i].to,p[i].dst,&dummy)!=0){rc=-EEXIST;goto end;}
    }
    rc=save_intent(&r,sizeof r);
    if(rc)goto end;
    rc=move_dir(p,0);
    if(rc){
        if(clear_intent())rc=stop_view();
        goto end;
    }
#ifdef MINI_TEST_FAULTS
    if(getenv("MINI_KILL_AFTER_FIRST"))_exit(88);
    if(getenv("MINI_FAIL_SECOND"))rc=-EIO;else
#endif
    rc=move_dir(p+1,0);
    if(rc && move_dir(p,1)){rc=stop_view();goto end;}
    if(flush_pair(p)||flush_pair(p+1)||clear_intent())rc=stop_view();
end:
    close_pair(p);close_pair(p+1);
    return rc;
}
