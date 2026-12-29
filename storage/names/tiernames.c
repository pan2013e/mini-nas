// SPDX-License-Identifier: GPL-3.0-or-later
// TierFS share integration. File data and share/byte locks stay in Samba.
#include "includes.h"
#include "smbd/smbd.h"
#include "system/filesys.h"
#include "name-query.h"
#include "directories.h"

static NTSTATUS real_name(struct vfs_handle_struct *handle,
                          struct files_struct *parent,const char *name,
                          TALLOC_CTX *ctx,char **found)
{
    char request[256]={0};
    if(directory_alias_at(parent,name,request)){
        *found=talloc_strdup(ctx,request);
        return *found?NT_STATUS_OK:NT_STATUS_NO_MEMORY;
    }
    size_t len=strlen(name);
    if(len && len<sizeof request && !strpbrk(name,"~/:*?\\<>|\"") &&
       name[len-1]!='.' && name[len-1]!=' '){
        int fd=openat(fsp_get_pathref_fd(parent),".",O_RDONLY|O_DIRECTORY|O_CLOEXEC);
        if(fd>=0){
            memcpy(request,name,len);
            int answer=ioctl(fd,TN_MISSING,request);
            close(fd);
            if(answer==TN_ABSENT)return NT_STATUS_OBJECT_NAME_NOT_FOUND;
        }
    }
    return SMB_VFS_NEXT_GET_REAL_FILENAME_AT(handle,parent,name,ctx,found);
}

#include "observe.h"
#include "cadence.h"
#include "mac-id.h"
#include "save.h"
#include "listing.h"
static struct vfs_fn_pointers functions={
    .readdir_fn=alias_readdir,
    .fstat_fn=mac_fstat,
    .fstatat_fn=mac_fstatat,
    .fs_file_id_fn=reported_id,
    .get_real_filename_at_fn=real_name,
    .fget_nt_acl_fn=save_get_acl,
    .fset_nt_acl_fn=save_set_acl,
    .create_file_fn=save_open,
    .openat_fn=trace_openat,
    .close_fn=trace_close,
    .fdopendir_fn=trace_enum,
    .renameat_fn=save_rename,
    .unlinkat_fn=trace_unlink,
};
static_decl_vfs;
NTSTATUS samba_init_module(TALLOC_CTX *ctx)
{
    return smb_register_vfs(SMB_VFS_INTERFACE_VERSION,"tiernames",&functions);
}
