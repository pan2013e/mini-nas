# The pinned Alpine builder supplies a compiler only. No Node, Samba or
# unionfs-fuse is present in the final image.
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS build
RUN apk add --no-cache build-base fuse3-dev
WORKDIR /build
COPY *.c *.h ./
RUN cc -std=gnu11 -O2 -Wall -Wextra -Werror -D_FILE_OFFSET_BITS=64 -pthread tierfs.c -lfuse3 -o /tierfs
RUN mkdir -p /minimal/lib /minimal/usr/lib /minimal/usr/bin && cp -L /lib/ld-musl-*.so.1 /minimal/lib/ && cp -L /usr/lib/libfuse3.so.4 /minimal/usr/lib/ && cp /tierfs /minimal/usr/bin/tierfs
FROM build AS tests
COPY tests/host-meta.c tests/transfer-io.c /build/
RUN cc -std=gnu11 -O2 -Wall -Wextra -Werror -D_FILE_OFFSET_BITS=64 -pthread host-meta.c -lfuse3 -o /host-meta && /host-meta
RUN cc -std=gnu11 -O2 -Wall -Wextra -Werror -D_FILE_OFFSET_BITS=64 -DMINI_TEST_FAULTS -pthread tierfs.c -lfuse3 -o /faultfs
RUN cc -std=gnu11 -O2 -Wall -Wextra -Werror -D_FILE_OFFSET_BITS=64 -pthread transfer-io.c -lfuse3 -o /transfer-io && /transfer-io
FROM scratch AS binaries
COPY --from=tests /tierfs /faultfs /
FROM scratch AS minimal
COPY --from=build /minimal/ /
ENTRYPOINT ["/usr/bin/tierfs"]
