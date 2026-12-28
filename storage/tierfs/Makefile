CC ?= cc
CFLAGS ?= -O2 -Wall -Wextra
DEPS = tierfs.c paths.h intent.h case.h spelling.h replace.h mover.h appledouble.h fast.h buffers.h posix.h kernel-read.h lease.h accelerate.h merge.h record.h stats.h names.h name-query.h fold.h fold-table.h
tierfs: $(DEPS)
	$(CC) -std=gnu11 $(CFLAGS) -D_FILE_OFFSET_BITS=64 -pthread tierfs.c -lfuse3 -o $@
clean:
	rm -f tierfs
.PHONY: clean
