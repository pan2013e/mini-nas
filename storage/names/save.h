// SPDX-License-Identifier: GPL-3.0-or-later
#include "libcli/security/security.h"
#include "librpc/gen_ndr/smb2_lease_struct.h"
#include "libcli/smb/smb2_create_blob.h"

// This share uses immutable share-level authorization. A writable Windows
// handle can round-trip our exact projected DACL, never install a new one.
static bool managed_file(files_struct *fsp)
{
    return !fsp->fsp_flags.is_directory && !fsp->fsp_flags.posix_open &&
           !fsp->fsp_name->stream_name && CAN_WRITE(fsp->conn) &&
           S_ISREG(fsp->fsp_name->st.st_ex_mode) &&
           fsp->fsp_name->st.st_ex_uid==0 && fsp->fsp_name->st.st_ex_gid==100;
}

static NTSTATUS save_get_acl(vfs_handle_struct *h, files_struct *fsp,
                             uint32_t bits,TALLOC_CTX *ctx,
                             struct security_descriptor **out)
{
    if (!(bits&SECINFO_DACL) || !managed_file(fsp))
        return SMB_VFS_NEXT_FGET_NT_ACL(h,fsp,bits,ctx,out);
    // A DACL-only query must produce the same ACEs as a full descriptor.
    NTSTATUS status=SMB_VFS_NEXT_FGET_NT_ACL(h,fsp,bits|SECINFO_GROUP,ctx,out);
    if (!NT_STATUS_IS_OK(status) || !*out) return status;
    const struct dom_sid *group=(*out)->group_sid;
    if (!(bits&SECINFO_GROUP)) (*out)->group_sid=NULL;
    if (!(*out)->dacl || !group) return status;
    struct security_acl *acl=(*out)->dacl;
    const uint32_t required=SEC_FILE_WRITE_DATA|SEC_FILE_WRITE_ATTRIBUTE|SEC_STD_READ_CONTROL;
    for (uint32_t i=0;i<acl->num_aces;i++) {
        struct security_ace *ace=&acl->aces[i];
        if (ace->type==SEC_ACE_TYPE_ACCESS_ALLOWED && ace->flags==0 &&
            (ace->access_mask & required)==required &&
            dom_sid_equal(&ace->trustee,group))
            ace->access_mask |= SEC_STD_WRITE_DAC;
    }
    return status;
}

// Some SMB clients sort explicit allows by SID and re-encode the ACL
// revision. Order is immaterial only for a flat list of ordinary allows.
// Compare a multiset, preserving every mask, trustee and duplicate.
static bool same_permissions(const struct security_acl *a,const struct security_acl *b)
{
    if (!a || !b || !a->num_aces || a->num_aces>16 || a->num_aces!=b->num_aces)
        return false;
    unsigned used=0;
    for(uint32_t i=0;i<a->num_aces;i++){
        if(a->aces[i].type!=SEC_ACE_TYPE_ACCESS_ALLOWED || a->aces[i].flags)
            return false;
        uint32_t j=0;
        for(;j<b->num_aces;j++)
            if(!(used&(1u<<j)) && security_ace_equal(&a->aces[i],&b->aces[j]))break;
        if(j==b->num_aces)return false;
        used|=1u<<j;
    }
    return true;
}

static NTSTATUS save_set_acl(vfs_handle_struct *h, files_struct *fsp,
                             uint32_t bits,const struct security_descriptor *wanted)
{
    if (!managed_file(fsp))
        return SMB_VFS_NEXT_FSET_NT_ACL(h,fsp,bits,wanted);
    if (!wanted || !wanted->dacl || !(bits&SECINFO_DACL) ||
        (bits & ~(SECINFO_DACL|SECINFO_PROTECTED_DACL|SECINFO_UNPROTECTED_DACL)))
        return NT_STATUS_ACCESS_DENIED;
    TALLOC_CTX *ctx=talloc_new(NULL);
    if (!ctx) return NT_STATUS_NO_MEMORY;
    struct security_descriptor *current=NULL;
    NTSTATUS status=save_get_acl(h,fsp,SECINFO_OWNER|SECINFO_GROUP|SECINFO_DACL,ctx,&current);
    if (NT_STATUS_IS_OK(status)) {
        const uint16_t flags=SEC_DESC_DACL_PRESENT|
            SEC_DESC_DACL_AUTO_INHERIT_REQ|SEC_DESC_DACL_AUTO_INHERITED;
        if (!current || !current->dacl ||
            ((current->type^wanted->type)&flags) ||
            ((bits&SECINFO_UNPROTECTED_DACL) && (current->type&SEC_DESC_DACL_PROTECTED)) ||
            ((bits&SECINFO_PROTECTED_DACL) && !(current->type&SEC_DESC_DACL_PROTECTED)) ||
            !same_permissions(current->dacl,wanted->dacl))
            status=NT_STATUS_ACCESS_DENIED;
    }
    talloc_free(ctx);
    return status;
}

// smbd 4.23 applies ExtA *after* creating/truncating the destination.
// Preflight Samba's private EA names before handing off a mutating CREATE.
// Never drop an EA or report a successful copy with missing metadata.
static NTSTATUS preflight_create_eas(const struct ea_list *eas)
{
    bool unsupported = false;
    for (const struct ea_list *e = eas; e; e = e->next) {
        fstring key;
        if (!e->ea.name) return NT_STATUS_INVALID_PARAMETER;
        fstrcpy(key, "user.");
        fstrcat(key, e->ea.name);
        if (!samba_private_attr_name(key)) continue;
        if (!strequal(key, "user.org.netatalk.Metadata"))
            return NT_STATUS_ACCESS_DENIED;
        unsupported = true;
    }
    return unsupported ? NT_STATUS_EAS_NOT_SUPPORTED : NT_STATUS_OK;
}

// Do not grant a client a cached handle that can outlive Close and race
// the next rename. Samba still checks every share mode and byte-range lock.
static NTSTATUS save_open(vfs_handle_struct *h,struct smb_request *req,
        files_struct *parent,struct smb_filename *name,uint32_t access,
        uint32_t sharing,uint32_t disposition,uint32_t options,uint32_t attrs,
        uint32_t oplock,const struct smb2_lease *lease,uint64_t allocation,
        uint32_t priv,struct security_descriptor *sd,struct ea_list *eas,
        files_struct **out,int *info,const struct smb2_create_blobs *in_blobs,
        struct smb2_create_blobs *out_blobs)
{
    if (eas && disposition != FILE_OPEN) {
        NTSTATUS status = preflight_create_eas(eas);
        if (!NT_STATUS_IS_OK(status)) {
            trace_event(h, "ea_refused", NULL, name->base_name, NULL, NULL,
                        req ? req->mid : 0, 0, access, sharing, 0, 0,
                        disposition, NT_STATUS_V(status));
            return status;
        }
    }
    struct smb2_lease adjusted;
    // A new lease on a transient save file must not follow the old
    // temporary name after rename. Never modify an actual reconnect or
    // persistent-handle request, or the durable policy of ordinary data.
    bool durable=false,reconnect=false;
    uint32_t requested=lease?lease->lease_state:0;
    const char *leaf=strrchr(name->base_name,'/');
    leaf=leaf?leaf+1:name->base_name;

    bool scratch=(attrs&FILE_ATTRIBUTE_TEMPORARY) ||
        temporary_leaf(leaf);
    if (in_blobs) {
        for (uint32_t i=0;i<in_blobs->num_blobs;i++) {
            const char *tag=in_blobs->blobs[i].tag;
            if (!strcmp(tag,"AAPL")) {
                mark_apple(h);
            }
            if (!strcmp(tag,"DHnQ") || !strcmp(tag,"DH2Q")) durable=true;
            if (!strcmp(tag,"DHnC") || !strcmp(tag,"DH2C")) reconnect=true;
            if (!strcmp(tag,"DH2Q")) {
                const DATA_BLOB *blob=&in_blobs->blobs[i].data;
                if (blob->length<8 || IVAL(blob->data,4)!=0) reconnect=true;
            }
        }
    }
    // Windows held H on the alternate Unicode spelling for seconds after
    // unlink of the stored name. Limit the change to fully shared reads.
    bool alias=lease && req && !reconnect && durable && !apple_tree(h) &&
        sharing==7 && disposition==FILE_OPEN && access==SEC_RIGHTS_FILE_READ &&
        !name->stream_name && !(name->flags&SMB_FILENAME_POSIX_PATH) &&
        get_remote_arch()==RA_VISTA && alternate_read(parent,leaf);
    if (lease && req && !reconnect && (!durable || scratch || alias) &&
        !apple_tree(h) && get_remote_arch()==RA_VISTA &&
        CAN_WRITE(h->conn) && !name->stream_name &&
        !(VALID_STAT(name->st) && S_ISDIR(name->st.st_ex_mode)) &&
        !(options & FILE_DIRECTORY_FILE) && !(name->flags & SMB_FILENAME_POSIX_PATH) &&
        (lease->lease_state & SMB2_LEASE_HANDLE) && (lease->lease_state & SMB2_LEASE_READ)) {
        adjusted=*lease;
        adjusted.lease_state &= ~SMB2_LEASE_HANDLE;
        lease=&adjusted;
    }
    uint64_t mid=req?req->mid:0;
    if(!lease && !reconnect && !durable && !name->stream_name &&
       !(name->flags & SMB_FILENAME_POSIX_PATH) && CAN_WRITE(h->conn) &&
       defer_probe(h,req,name->base_name,access,sharing,disposition,options)){
        trace_event(h,"defer",NULL,name->base_name,NULL,NULL,mid,0,access,sharing,0,0,0,0);
        return NT_STATUS_PENDING;
    }
    NTSTATUS rc=SMB_VFS_NEXT_CREATE_FILE(h,req,parent,name,access,sharing,disposition,options,
           attrs,oplock,lease,allocation,priv,sd,eas,out,info,in_blobs,out_blobs);
    files_struct *file=NT_STATUS_IS_OK(rc)&&out?*out:NULL;
    if(file && req && req->smb2req && scratch && !file->fsp_flags.is_directory)
        mark_save(h,name->base_name,access,sharing,disposition,durable || reconnect);
    uint32_t granted=(file&&file->lease)?file->lease->lease.lease_state:0;
    trace_event(h,req?"create":"internal",NULL,name->base_name,
                NULL,NULL,mid,file?file->fnum:0,access,sharing,requested,granted,
                (disposition&0xff)|(durable?256:0)|(scratch?512:0)|(reconnect?1024:0)|(alias?2048:0),
                NT_STATUS_V(rc));
    return rc;
}

// A successful kernel rename between two aliases need not reach FUSE.
// Detect a confirmed unchanged entry without issuing a second mutation.
// Only case-only leaf renames pay for this independent enumeration.
static bool case_noop(files_struct *parent, const struct smb_filename *from,
                      files_struct *target, const struct smb_filename *to)
{
    const char *a=from->base_name,*b=to->base_name;
    if (!a || !b || !strcmp(a,b) || !strequal(a,b) ||
        strchr(a,'/') || strchr(b,'/') || from->stream_name || to->stream_name)
        return false;
    int oldfd=fsp_get_pathref_fd(parent),newfd=fsp_get_pathref_fd(target);
    struct stat x,y;
    if (fstat(oldfd,&x) || fstat(newfd,&y) ||
        x.st_ino!=y.st_ino || x.st_dev!=y.st_dev) return false;
    int fd=openat(newfd,".",O_DIRECTORY|O_NOFOLLOW|O_RDONLY|O_CLOEXEC);
    if(fd<0)return false;
    DIR *dir=fdopendir(fd);
    if(!dir){close(fd);return false;}
    bool old=false,found=false;
    for (;;) {
        errno=0;
        struct dirent *e=readdir(dir);
        if(!e){if(errno)old=false;break;}
        if(!strcmp(e->d_name,b)){found=true;break;}
        if(!strcmp(e->d_name,a))old=true;
    }
    closedir(dir);
    return old && !found && VALID_STAT(from->st) &&
        !fstatat(oldfd,a,&x,AT_SYMLINK_NOFOLLOW) &&
        x.st_dev==from->st.st_ex_dev && x.st_ino==from->st.st_ex_ino;
}

static int save_rename(vfs_handle_struct *h,files_struct *p,const struct smb_filename *a,
                       files_struct *q,const struct smb_filename *b,const struct vfs_rename_how *how)
{
    int rc=SMB_VFS_NEXT_RENAMEAT(h,p,a,q,b,how);
    int saved=errno;
    if(!rc && case_noop(p,a,q,b)){
        rc=-1;
        saved=EIO;
    }
    if(!rc)saved_pair(h,p,a->base_name,q,b->base_name);
    trace_event(h,"rename",trace_parent(p),a->base_name,trace_parent(q),b->base_name,
                0,0,0,0,0,0,how->flags,rc?saved:0);
    errno=saved;
    return rc;
}
