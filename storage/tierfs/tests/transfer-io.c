// Test the live copy and readback paths with both genuine EOF and injected
// failures. Faults exist only in the standalone test translation unit.
#define _GNU_SOURCE
#include <assert.h>
#include <errno.h>
#include <unistd.h>
static int fail_read, zero_read, zero_write;
static ssize_t test_read(int fd, void *b, size_t len, off_t pos)
{
    if (fd == fail_read) {errno = EIO; return -1;}
    if (fd == zero_read) return 0;
    return pread(fd, b, len, pos);
}
static ssize_t test_write(int fd, const void *b, size_t len, off_t pos)
{
    if (fd == zero_write) return 0;
    return pwrite(fd, b, len, pos);
}
#define pread test_read
#define pwrite test_write
#define main tierfs_daemon_main
#include "tierfs.c"
#undef main

int main(void)
{
    FILE *a = tmpfile(), *b = tmpfile();
    assert(a && b);
    int src = fileno(a), dst = fileno(b);
    for (int i=0; i<3; i++) base[i] = "/tmp";
    hot = cold = statefd = open("/tmp", O_RDONLY|O_DIRECTORY);
    assert(statefd >= 0 && intact());
    unsigned char buf[4096] = {1};
    struct stat before;
    assert(write(src, buf, sizeof buf) == sizeof buf && !fstat(src, &before));
    zero_read = src;
    assert(transfer_blocks(src, dst, &before, 0, NULL) == -EIO);
    zero_read = 0;
    zero_write = dst;
    assert(transfer_blocks(src, dst, &before, 0, NULL) == -EIO);
    zero_write = 0;
    assert(!transfer_blocks(src, dst, &before, 0, NULL));
    assert(!transfer_blocks(src, dst, &before, 1, NULL));
    assert(!ftruncate(dst, 32));
    assert(transfer_blocks(src, dst, &before, 1, NULL) == -EIO);
    assert(!ftruncate(dst, sizeof buf));
    assert(pwrite(dst, "X", 1, 0) == 1);
    assert(transfer_blocks(src, dst, &before, 1, NULL) == -EIO);
    assert(!ftruncate(src, 32));
    fail_read = src;
    assert(transfer_blocks(src, dst, &before, 0, NULL) == -EIO);
    fail_read = 0;
    assert(transfer_blocks(src, dst, &before, 0, NULL) == -EAGAIN);
    assert(transfer_blocks(src, dst, &before, 1, NULL) == -EAGAIN);
    assert(checked_blocks(src, dst, before.st_size, 1, 0, NULL, NULL) == -EIO);
    before.st_ino++;
    assert(transfer_blocks(src, dst, &before, 0, NULL) == -EIO);
    assert(early_eof(-1, 32, &before) == -EIO);
    fclose(a);
    fclose(b);
    close(statefd);
    puts("PASS source truncation vs read/write errors, replay EOF and verify mismatch");
    return 0;
}
