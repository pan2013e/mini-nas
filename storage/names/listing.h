// SPDX-License-Identifier: GPL-3.0-or-later
#include "smbd/globals.h"
#include "lib/util/server_id.h"
#include "messages.h"
#include "locking/leases_db.h"
#include "librpc/gen_ndr/open_files.h"

// A Windows redirector can answer an alternate-spelling open locally from
// a leased listing, without consulting the normalization-aware backing store.
// Only a hint: never change the name, file ID, ACL, or an open result.
static bool listing_needs_refresh(const char *name)
{
    while (*name) {
        if ((unsigned char)*name < 128) {
            name++;
            continue;
        }
        size_t width = 0;
        codepoint_t cp = next_codepoint(name, &width);
        if (!width || cp == INVALID_CODEPOINT) return false;
        size_t lo = 0, hi = ARRAY_SIZE(canonical_ranges);
        while (lo < hi) {
            size_t i = lo + (hi-lo)/2;
            if (cp < canonical_ranges[i].first) hi = i;
            else if (cp > canonical_ranges[i].last) lo = i+1;
            else return true;
        }
        name += width;
    }
    return false;
}

struct name_recall {
    files_struct *dir;
    bool sent;
};

static bool recall_listing(struct share_mode_entry *e, void *opaque)
{
    struct name_recall *r = opaque;
    files_struct *p = r->dir;
    struct smbd_server_connection *server = p->conn->sconn;
    uint32_t state = 0;
    bool breaking = false;
    NTSTATUS status;
    struct server_id self = messaging_server_id(server->msg_ctx);
    if (!server_id_equal(&self, &e->pid) ||
        !GUID_equal(&server->client->global->client_guid, &e->client_guid))
        return false;

    // The lease often belongs to an earlier open of this directory. Do not
    // recall another tree's leases or another client's view of the folder.
    files_struct *owner = file_find_dif(server, p->file_id, e->share_file_id);
    if (!owner || owner->conn != p->conn || !owner->fsp_flags.is_directory ||
        !owner->lease || !smb2_lease_key_equal(&owner->lease->lease.lease_key,
                                               &e->lease_key)) return false;
    status = leases_db_get(&e->client_guid, &e->lease_key, &p->file_id,
                           &state, &breaking, NULL, NULL, NULL, NULL);
    if (!NT_STATUS_IS_OK(status) || breaking || !(state & SMB2_LEASE_READ))
        return false;
    status = send_break_message(server->msg_ctx, &p->file_id, e, OPLOCK_NONE);
    if (NT_STATUS_IS_OK(status)) r->sent = true;
    return false;
}

static struct dirent *alias_readdir(vfs_handle_struct *h, files_struct *p, DIR *dir)
{
    struct dirent *e = SMB_VFS_NEXT_READDIR(h,p,dir);
    // Only query-directory searches own a dptr. Exclude internal scans
    // (including pathname conversion while another share-mode lock is held).
    if (!e || !p || !p->mid || !p->dptr || !p->fsp_flags.is_fsa || p->fsp_flags.posix_open ||
        !p->fsp_flags.is_directory || p->fsp_flags.is_pathref || p->fsp_flags.closing ||
        apple_tree(h) || !lp_smb3_directory_leases() || get_remote_arch() != RA_VISTA ||
        VFS_FETCH_FSP_EXTENSION(h,p)) return e;
    int saved = errno;
    if (!possible_alias(e->d_name) || !listing_needs_refresh(e->d_name)) {
        errno = saved;
        return e;
    }
    // At most one lease walk per directory handle, even for a wide folder.
    // Use the server's normal asynchronous break and acknowledgement path.
    if (VFS_ADD_FSP_EXTENSION(h,p,bool,NULL)) {
        struct name_recall r = { .dir=p };
        struct share_mode_lock *lck = get_existing_share_mode_lock(talloc_tos(),p->file_id);
        if (lck) {
            share_mode_forall_leases(lck,recall_listing,&r);
            TALLOC_FREE(lck);
        }
        if (r.sent) trace_event(h,"dir_recall",NULL,trace_parent(p),NULL,NULL,
                                p->mid,0,0,0,0,0,0,0);
    }
    errno = saved;
    return e;
}
