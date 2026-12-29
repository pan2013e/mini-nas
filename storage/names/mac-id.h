// SPDX-License-Identifier: GPL-3.0-or-later
// A Mac can keep a vnode's previous name after another client moves it.
// Disambiguate regular directory entries for Apple clients only. This is
// the *reported* ID, never Samba's file_id_create, a lock or lookup key.
// Do not change stat_ex (also used in durable reconnect cookies).
struct mac_entry {
    dev_t dev;
    ino_t ino;
    uint64_t id;
};
struct mac_names {
    struct mac_entry entries[256];
};

// The first CREATE with an AAPL context marks the tree. The sentinel
// preserves the previous conservative lease behaviour on allocation failure.
static void mark_apple(vfs_handle_struct *h)
{
    if (apple_tree(h)) return;
    if (h->data) talloc_free(h->data);
    struct save_pair *state = talloc_zero(h, struct save_pair);
    if (!state) {
        h->data = h;
        return;
    }
    state->apple = true;
    h->data = state;
}

static struct mac_names *mac_table(vfs_handle_struct *h)
{
    if (!apple_tree(h) || h->data == h) return NULL;
    struct save_pair *state = h->data;
    if (!state->names) state->names = talloc_zero(state, struct mac_names);
    return state->names;
}

// Linux pathref descriptors keep this independent of share aliases and
// client casing. Only a hash survives this call. Never reopen the link.
static void mac_observe(vfs_handle_struct *h, int fd, const char *leaf,
                        const SMB_STRUCT_STAT *st)
{
    if (fd < 0 || !S_ISREG(st->st_ex_mode)) return;
    struct mac_names *table = mac_table(h);
    if (!table) return;
    char proc[64], path[PATH_MAX];
    snprintf(proc, sizeof proc, "/proc/self/fd/%d", fd);
    ssize_t n = readlink(proc, path, sizeof path);
    if (n <= 0 || (size_t)n >= sizeof path) return;
    if (leaf) {
        size_t len = strlen(leaf);
        if (len + 1 > sizeof path - n || strchr(leaf, '/')) return;
        path[n++] = '/';
        memcpy(path + n, leaf, len);
        n += len;
    }
    // FNV-1a over the name plus the real inode. Keep directory IDs and
    // case-only spelling changes stable. Never report zero: macOS can
    // otherwise issue DELETE before a case-only rename in an aliased parent.
    uint64_t hash = UINT64_C(14695981039346656037);
    for (ssize_t i = 0; i < n; i++) {
        unsigned char c = path[i];
        if (c >= 'A' && c <= 'Z') c += 'a' - 'A';
        hash = (hash ^ c) * UINT64_C(1099511628211);
    }
    table->entries[st->st_ex_ino % ARRAY_SIZE(table->entries)] = (struct mac_entry){
        st->st_ex_dev, st->st_ex_ino, hash
    };
}

static int mac_fstat(vfs_handle_struct *h, files_struct *f, SMB_STRUCT_STAT *st)
{
    int rc = SMB_VFS_NEXT_FSTAT(h, f, st);
    if (!rc && apple_tree(h) && !f->fsp_flags.posix_open) {
        int saved = errno;
        mac_observe(h, fsp_get_pathref_fd(f), NULL, st);
        errno = saved;
    }
    return rc;
}

static int mac_fstatat(vfs_handle_struct *handle, const files_struct *dir,
                       const struct smb_filename *file, SMB_STRUCT_STAT *st, int flags)
{
    int rc = SMB_VFS_NEXT_FSTATAT(handle, dir, file, st, flags);
    if (!rc && apple_tree(handle) && !(file->flags & SMB_FILENAME_POSIX_PATH)) {
        int saved = errno;
        mac_observe(handle, fsp_get_pathref_fd(dir), file->base_name, st);
        errno = saved;
    }
    return rc;
}

static uint64_t reported_id(vfs_handle_struct *h, const SMB_STRUCT_STAT *st)
{
    uint64_t id = SMB_VFS_NEXT_FS_FILE_ID(h, st);
    if (!apple_tree(h) || !S_ISREG(st->st_ex_mode)) return id;
    struct mac_names *table = mac_table(h);
    if (!table) return id;
    const struct mac_entry *entry = &table->entries[st->st_ex_ino % ARRAY_SIZE(table->entries)];
    if (entry->dev != st->st_ex_dev || entry->ino != st->st_ex_ino) return id;
    return ((entry->id ^ id) & INT64_MAX) | (UINT64_C(1) << 62);
}
