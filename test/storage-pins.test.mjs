import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DirectoryPins} from '../storage/storage.mjs';
test('reuse an open handle for every share, deny a replacement under the same name',()=>{
  const parent=fs.mkdtempSync(join(tmpdir(),'nas-pin-')),share=join(parent,'Data');
  fs.mkdirSync(share);
  const pins=new DirectoryPins();
  try {
    const id=pins.identity(share);
    const fd=pins.handles.get(share);
    for(let i=0;i<150;i++){
      fs.writeFileSync(join(share,'example'),String(i));
      assert.equal(pins.identity(share),id);
      assert.equal(pins.handles.get(share),fd);
    }
    assert.equal(pins.handles.size,1);
    fs.renameSync(share,join(parent,'Old'));
    fs.mkdirSync(share);
    assert.throws(()=>pins.identity(share),/replaced/);
    fs.rmdirSync(share);
    fs.symlinkSync(join(parent,'Old'),share);
    assert.throws(()=>pins.identity(share),/replaced/);
    pins.close();
    assert.throws(()=>fs.fstatSync(fd),{code:'EBADF'});
  } finally {
    pins.close();
    fs.rmSync(parent,{recursive:true,force:true});
  }
});
