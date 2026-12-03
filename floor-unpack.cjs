const fs=require('fs'),path=require('path');
const pack=JSON.parse(fs.readFileSync('floor-pack.json','utf8'));
for(const [p,c] of Object.entries(pack.files)){fs.mkdirSync(path.dirname(p)||'.',{recursive:true});fs.writeFileSync(p,c);}
const pj=JSON.parse(fs.readFileSync('package.json','utf8'));
pj.dependencies={...pj.dependencies,esbuild:'0.24.2',bs58:'4.0.1',buffer:'6.0.3'};
pj.scripts={...pj.scripts,build:'node build.cjs',test:'node test.hedge.mjs'};
fs.writeFileSync('package.json',JSON.stringify(pj,null,2));
const mp='data/markets.json';const d=JSON.parse(fs.readFileSync(mp,'utf8'));
const have=new Set(d.markets.map(m=>m.id));let add=0;
for(const m of pack.ladder){if(!have.has(m.id)){d.markets.push(m);add++}}
if(add)fs.writeFileSync(mp,JSON.stringify(d,null,2));
console.log('unpacked',Object.keys(pack.files).length,'files, ladder markets added',add);
