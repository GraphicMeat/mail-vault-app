// Local approval binaries only. Do not sign for distribution, install or
// modify the shipping Xcode project or the shipping frontend directories.
import {spawnSync} from 'node:child_process';
import {cpSync,copyFileSync,mkdirSync,readFileSync,writeFileSync,existsSync} from 'node:fs';
import {resolve} from 'node:path';

const platform=process.argv[2];
if(!['desktop','mobile'].includes(platform))throw Error('Choose desktop or mobile');
const phone=platform==='mobile';
const config=JSON.parse(readFileSync((phone?'src-tauri-mobile':'src-tauri')+'/tauri.aria.conf.json'));
const out=resolve('target/aria-preview');
function run(bin,args,env={}){
  const child=spawnSync(bin,args,{stdio:'inherit',env:{...process.env,...env}});
  if(child.status!==0)throw child.error||new Error(bin+' failed');
}
run('npm',['run',phone?'preview:phone:web':'preview:desktop:web']);
const cargoEnv={RUSTC_WRAPPER:'',CARGO_PROFILE_DEV_DEBUG:'0'};
const dir=phone?'target/aria-ios':'target/aria-mac';
const common=['build','--locked','--target-dir',dir,'-p'];
// Tauri stages the shipping sidecar into the shell target directory.
const helper='target/aria-helper';
if(!phone)run('cargo',['build','--locked','--target-dir',helper,'-p','mailvault-daemon'],cargoEnv);
const schemas=phone?[]:['acl-manifests','capabilities','desktop-schema','macOS-schema']
.map(name=>'src-tauri/gen/schemas/'+name+'.json').filter(path=>existsSync(path)).map(path=>[path,readFileSync(path)]);
try {
run('cargo',[...common,...(phone?['mailvault-mobile','--lib','--features','tauri/custom-protocol','--target','aarch64-apple-ios-sim']:
['mailvault','--no-default-features','--features','custom-protocol,blitz-render,aria-preview'])],
{...cargoEnv,TAURI_CONFIG:JSON.stringify(config)});
} finally {
  for(const [path,data] of schemas)if(!existsSync(path)||!readFileSync(path).equals(data))writeFileSync(path,data);
}

if(phone){
  const root=out+'/apple';
  mkdirSync(root,{recursive:true});
  for(const name of ['Assets.xcassets','Sources','assets','LaunchScreen.storyboard','mailvault-mobile.xcodeproj','mailvault-mobile_iOS']){
    cpSync('src-tauri-mobile/gen/apple/'+name,root+'/'+name,{recursive:true});
  }
  const project=root+'/mailvault-mobile.xcodeproj';
  const pbx=project+'/project.pbxproj';
  const original=readFileSync(pbx,'utf8');
  // Link the just-built mobile library in the isolated project. The shipping
  // prebuild script would ask the Tauri CLI to rebuild with shipping settings.
  const text=original.replace(/shellScript = "npm run -- mobile:tauri .*?";/g,'shellScript = "test -s \\"$SRCROOT/Externals/arm64/debug/libapp.a\\"";');
  if(text===original||text.includes('mobile:tauri'))throw Error('Unexpected Xcode build phases');
  writeFileSync(pbx,text);
  mkdirSync(root+'/Externals/arm64/debug',{recursive:true});
  copyFileSync(dir+'/aarch64-apple-ios-sim/debug/libmailvault_mobile_lib.a',root+'/Externals/arm64/debug/libapp.a');
  run('xcodebuild',['-project',project,'-scheme','mailvault-mobile_iOS','-configuration','debug','-sdk','iphonesimulator',
    '-destination','generic/platform=iOS Simulator','-derivedDataPath',out+'/derived','ARCHS=arm64','ONLY_ACTIVE_ARCH=YES',
    'PRODUCT_BUNDLE_IDENTIFIER='+config.identifier,'PRODUCT_NAME='+config.productName,'CONFIGURATION_BUILD_DIR='+out+'/simulator','build']);
}else{
  const path=out+'/'+config.productName+'.app';
  const contents=path+'/Contents';
  mkdirSync(contents+'/MacOS',{recursive:true});
  mkdirSync(contents+'/Resources',{recursive:true});
  copyFileSync(dir+'/debug/mailvault',contents+'/MacOS/MailVaultPreview');
  copyFileSync(helper+'/debug/mailvault-daemon',contents+'/MacOS/mailvault-daemon');
  copyFileSync('src-tauri/icons/icon.icns',contents+'/Resources/icon.icns');
  mkdirSync(out+'/MailVault Data',{recursive:true});
  const marker=out+'/MailVault Data/portable.json';
  if(!existsSync(marker))writeFileSync(marker,JSON.stringify({version:1}));
  writeFileSync(contents+'/Info.plist',`<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
  <key>CFBundleExecutable</key><string>MailVaultPreview</string>
  <key>CFBundleIdentifier</key><string>${config.identifier}</string>
  <key>CFBundleName</key><string>${config.productName}</string>
  <key>CFBundleIconFile</key><string>icon.icns</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  </dict></plist>`);
  run('codesign',['--force','--sign','-',contents+'/MacOS/mailvault-daemon']);
  run('codesign',['--force','--sign','-',path]);
}
