// SPDX-License-Identifier: GPL-3.0-or-later
// Samba retains normal name translation, ACLs, locking and all I/O. Only
// short-circuit a fallback scan on an explicit negative from the open view.
#include "includes.h"
#include "smbd/smbd.h"
#include "system/filesys.h"
#include "name-query.h"

static NTSTATUS real_name(struct vfs_handle_struct *handle,
                          struct files_struct *parent,const char *name,
                          TALLOC_CTX *ctx,char **found)
{
    char request[256]={0};
    size_t len=strlen(name);
    if(len && len<sizeof request && !strpbrk(name,"~/:*?\\") &&
       strspn(name,"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-_ ")==len){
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

static struct vfs_fn_pointers functions={.get_real_filename_at_fn=real_name};
static_decl_vfs;
NTSTATUS samba_init_module(TALLOC_CTX *ctx)
{
    return smb_register_vfs(SMB_VFS_INTERFACE_VERSION,"tiernames",&functions);
}
