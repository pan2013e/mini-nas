set -eu
mkdir -p guest
cd guest
mkdir bin usr usr/bin usr/lib lib modules dev proc sys volumes volumes/disk1 volumes/cache tmp
cp /bin/busybox.static bin/busybox
ln -s busybox bin/sh
cp /lib/ld-musl-*.so.1 lib/
cp -L /usr/bin/python3 usr/bin/
cp -r /usr/lib/python3.* usr/lib/
cp -L /usr/lib/libpython*.so.1.0 /usr/lib/libcrypto.so.3 /usr/lib/libz.so.1 usr/lib/
cp /tests/init /tests/check.py /source/mover.py /source/recovery.py .
chmod 755 init
k=$(ls /lib/modules |head -1)
for i in virtio_mmio virtio_blk xhci_pci usb_storage sd_mod ext4; do
  modprobe -S "$k" --show-depends "$i"
done |awk '$1=="insmod" && !a[$2]++{print $2}' |while read -r m; do
  n=${n:-0}
  n=$((n+1))
  out=$(printf 'modules/%03d.ko' "$n")
  case "$m" in
    *.gz) gzip -dc "$m" > "$out";;
    *.zst) zstd -dc "$m" > "$out";;
    *) cp "$m" "$out";;
  esac
done
find .|cpio -o -H newc >../init.cpio
