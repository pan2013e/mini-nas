"""TCG only. No host device, hypervisor socket, graphical display or network."""
import os,subprocess as sp,time
from pathlib import Path
import tempfile

def run(*cmd):
    sp.run(cmd,check=True,timeout=45)

def boot(step):
    log=Path('serial')
    log.write_bytes(b'')
    cmd=['qemu-system-aarch64','-accel','tcg','-machine','virt','-cpu','cortex-a72',
         '-m','384','-nodefaults','-nic','none','-display','none','-no-reboot',
         '-kernel','/boot/vmlinuz-virt','-initrd','init.cpio','-monitor','stdio',
         '-serial','file:serial','-append','console=ttyAMA0 panic=1 loglevel=4 nokaslr test='+step,
         '-drive','file=cache.img,format=raw,if=none,id=hot','-device','virtio-blk-device,drive=hot',
         '-drive','file=data.img,format=raw,if=none,id=cold','-device','qemu-xhci,id=controller',
         '-device','usb-storage,bus=controller.0,drive=cold,id=usbdata']
    p=sp.Popen(cmd,stdin=sp.PIPE,stdout=sp.DEVNULL)
    try:
        pulled=False
        end=time.monotonic()+45
        while time.monotonic()<end:
            text=log.read_text(errors='replace')
            if 'PULL_USB' in text and not pulled:
                p.stdin.write(b'device_del usbdata\n')
                p.stdin.flush()
                pulled=True
            if 'CUT_HERE' in text or 'GUEST_SUCCESS' in text:
                assert ('CUT_HERE' in text)==(step not in ('usb','verify'))
                if step=='usb':assert pulled and 'USB_GONE_SOURCE_OK' in text
                print(step,[l for l in text.splitlines() if l.startswith(('CUT','INTACT','USB_GONE','{'))],flush=True)
                return
            if p.poll() is not None or 'Traceback (' in text or 'Kernel panic' in text:break
            time.sleep(.025)
        raise RuntimeError(text[-1800:])
    finally:
        if p.poll() is None:p.kill()
        p.wait(10)

with tempfile.TemporaryDirectory(dir='/tmp') as tmp:
    os.chdir(tmp)
    run('sh','/tests/pack.sh')
    for step in ['partial','verified','published','durable','unlinked','usb']:
        for name in ['cache.img','data.img']:
            Path(name).unlink(missing_ok=True)
            run('truncate','-s','64M',name)
            run('mkfs.ext4','-q','-F','-E','lazy_itable_init=0,lazy_journal_init=0',name)
        boot(step)
        boot('verify')
        print('REBOOT PASS',step,flush=True)
