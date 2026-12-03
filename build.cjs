const path=require('path');
require('esbuild').build({entryPoints:['src/app.js'],bundle:true,minify:true,format:'iife',outfile:'app.js',platform:'browser',define:{global:'globalThis','process.env.NODE_ENV':'"production"'},alias:{process:path.resolve('stubs/process.js'),fs:path.resolve('stubs/fs.js')},logLevel:'info'}).catch(()=>process.exit(1));
