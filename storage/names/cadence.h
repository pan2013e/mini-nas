// SPDX-License-Identifier: GPL-3.0-or-later
// One short-lived, per-tree hint for repeated same-directory editor saves.
// This cache schedules metadata work only. It never supplies a file identity.
struct save_pair {
    bool apple;
    struct mac_names *names;
    char *source;
    char *target;
    uint64_t until;
    uint64_t pending;
};
static bool apple_tree(const vfs_handle_struct *h)
{
    return h->data == h || (h->data && ((struct save_pair *)h->data)->apple);
}
static uint64_t save_time(void)
{
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC,&ts)) return 0;
    return (uint64_t)ts.tv_sec*1000000+ts.tv_nsec/1000;
}
static bool temporary_leaf(const char *s)
{
    size_t len=strlen(s);
    return len>4 && strequal(s+len-4,".tmp");
}
static void saved_pair(vfs_handle_struct *h,const files_struct *p,const char *a,
                       const files_struct *q,const char *b)
{
    if (apple_tree(h) || get_remote_arch()!=RA_VISTA || !temporary_leaf(a) ||
        !trace_parent(p) || !trace_parent(q) || strcmp(trace_parent(p),trace_parent(q)) ||
        strchr(a,'/') || strchr(b,'/') || !strcmp(a,b)) return;
    const char *parent=trace_parent(p);
    struct save_pair *pair=talloc_zero(h,struct save_pair);
    if (!pair)return;
    if (!strcmp(parent,"."))parent="";
    const char *sep=*parent?"/":"";
    pair->source=talloc_asprintf(pair,"%s%s%s",parent,sep,a);
    pair->target=talloc_asprintf(pair,"%s%s%s",parent,sep,b);
    if (!pair->source || !pair->target){talloc_free(pair);return;}
    pair->until=save_time()+3000000;
    if(h->data)talloc_free(h->data);
    h->data=pair;
}

// Do not delay the SMB worker, a SET_INFO, a locked file or a failed request.
// Queue one as-yet unopened, fully shared attribute probe with Samba's own
// event loop. Samba runs its ordinary permission/locking checks on dispatch.
static bool defer_probe(vfs_handle_struct *h,struct smb_request *req,
                        const char *path,uint32_t access,uint32_t sharing,
                        uint32_t disposition,uint32_t options)
{
    if (!req || !req->smb2req || !h->data || apple_tree(h) ||
        sharing!=7 || access!=(SEC_STD_SYNCHRONIZE|SEC_FILE_READ_ATTRIBUTE) ||
        disposition!=FILE_OPEN || (options&(FILE_DIRECTORY_FILE|FILE_DELETE_ON_CLOSE)))
        return false;
    struct save_pair *pair=h->data;
    uint64_t now=save_time();
    if(!now || now>pair->pending || strcmp(path,pair->target))return false;
    pair->pending=0;
    if(lp_parm_int(SNUM(h->conn),"smbd","sharedelay",0)!=18000 ||
       open_was_deferred(req->xconn,req->mid))return false;
    // In the pinned Samba release this helper delegates to setup_poll_open,
    // which uses the SMB2 queue when req->smb2req is set. Never enable SMB1.
    return defer_smb1_sharing_violation(req);
}
static void mark_save(vfs_handle_struct *h,const char *path,uint32_t access,
                      uint32_t sharing,uint32_t disposition,bool durable)
{
    if(!h->data || apple_tree(h) || sharing!=7 || disposition!=FILE_OPEN ||
       access!=(SEC_STD_SYNCHRONIZE|SEC_FILE_READ_ATTRIBUTE|SEC_STD_DELETE))return;
    struct save_pair *pair=h->data;
    if(strcmp(path,pair->source))return;
    // A Windows durable reopen can be followed by a target probe that
    // completes *before* the redirector issues SET_INFO. Delaying that
    // probe extends the overlap. Retire any older hint for the same path.
    // Do not alter the granted handle, share mode or rename checks.
    uint64_t now=save_time();
    pair->pending=(!durable && now && now<=pair->until)?now+20000:0;
}
