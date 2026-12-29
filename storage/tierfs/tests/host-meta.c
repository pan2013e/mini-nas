// Test the real mirror_meta() on Linux without writing macOS-managed xattrs.
// Model the values that OrbStack returns for two independent, private inodes.
#define _GNU_SOURCE
#include <assert.h>
#include <errno.h>
#include <string.h>
#include <stdlib.h>
#include <sys/xattr.h>

static const char *key;
static int source, target;
static ssize_t sizes[2];
static unsigned char last_byte[2];

static ssize_t list_keys(int fd, char *list, size_t cap)
{
    size_t len = strlen(key) + 1;
    assert(fd == source && cap >= len);
    memcpy(list, key, len);
    return len;
}

static ssize_t get_key(int fd, const char *name, void *buf, size_t cap)
{
    assert((fd == source || fd == target) && !strcmp(name, key));
    int index = fd == target;
    ssize_t n = sizes[index];
    if (n < 0 || (size_t)n > cap) {
        errno = n < 0 ? ENODATA : ERANGE;
        return -1;
    }
    memset(buf, 0, n);
    if (n) ((unsigned char *)buf)[n - 1] = last_byte[index];
    return n;
}

#define flistxattr list_keys
#define fgetxattr get_key
static int forbidden_write(int fd, ...)
{
    (void)fd;
    abort();
}
#define fsetxattr forbidden_write
#define fremovexattr forbidden_write
#define main tierfs_daemon_main
#include "tierfs.c"
#undef main

static void check(ssize_t a, ssize_t b, int different, int expected)
{
    sizes[0] = a;
    sizes[1] = b;
    last_byte[0] = 1;
    last_byte[1] = different ? 2 : 1;
    assert(mirror_meta(source, target) == expected);
}

int main(void)
{
    FILE *a = tmpfile(), *b = tmpfile();
    assert(a && b);
    source = fileno(a);
    target = fileno(b);
    const char *names[] = {"com.apple.macl", "com.apple.provenance"};
    for (unsigned i = 0; i < 2; i++) {
        key = names[i];
        check(72, 72, 0, 0);
        check(11, 11, 0, 0);
        check(72, 72, 1, -EOPNOTSUPP);
        check(72, 71, 0, -EOPNOTSUPP);
        check(72, -1, 0, -EOPNOTSUPP);
        check(-1, 72, 0, -EOPNOTSUPP);
        check(0, 0, 0, -EOPNOTSUPP);
        check(257, 257, 0, -EOPNOTSUPP);
    }
    key = "com.apple.macl.extra";
    check(72, 72, 0, -EOPNOTSUPP);
    fclose(a);
    fclose(b);
    puts("TierFS host metadata comparison PASS");
    return 0;
}
