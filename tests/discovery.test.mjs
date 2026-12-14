import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {findWindowsNpmCodex} from '../scripts/backends.mjs';

for (const [arch,triple] of [['x64','x86_64'],['arm64','aarch64']]) {
  test('Windows npm '+arch+' finds a native client without executing batch launchers',t=>{
    const root=mkdtempSync(join(tmpdir(),'Trio npm 版本 & '));
    t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:4}));
    const pkg=join(root,'node_modules','@openai');
    const cli=join(pkg,'codex');
    const version='codex-win32-'+arch;
    const suffix=join('vendor',triple+'-pc-windows-msvc','codex','codex.exe');
    const client=base=>{
      const file=join(base,suffix);
      mkdirSync(dirname(file),{recursive:true});
      writeFileSync(file,'fixture');
      return file;
    };
    const old=client(cli);
    assert.equal(findWindowsNpmCodex([root],arch),null);
    writeFileSync(join(root,'codex.cmd'),'TEST PLACEHOLDER');
    assert.equal(findWindowsNpmCodex([root],arch),old);
    const global=client(join(pkg,version));
    assert.equal(findWindowsNpmCodex([root],arch),global);
    const local=client(join(cli,'node_modules','@openai',version));
    assert.equal(findWindowsNpmCodex([root],arch),local);
    assert.equal(findWindowsNpmCodex([root],arch==='arm64'?'x64':'arm64'),null);
    assert.equal(findWindowsNpmCodex([root],'ia32'),null);
  });
}
