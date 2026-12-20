import {spawnSync} from 'node:child_process';import {homedir} from 'node:os';
const bin=process.env.CHROMIUM??homedir()+'/.local/bin/chromium';
for(const [p,w,h] of [['home',411,891],["estados",932,1000]]){
 const r=spawnSync(bin,['--headless=new','--no-sandbox','--hide-scrollbars','--force-device-scale-factor=2.5',`--window-size=${w},${h}`,'--allow-file-access-from-files',`--screenshot=${process.cwd()}/${p}.png`,`file://${process.cwd()}/widget.html?p=${p}`],{encoding:'utf8'});
 console.log(p,r.status,(r.stderr||'').split('\n').filter(l=>/written|rror/.test(l)).join(' | '));}
