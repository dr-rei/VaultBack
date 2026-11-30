import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

function deferred() { let resolve!: (value: any) => void; const promise=new Promise<any>(yes=>{resolve=yes;}); return {promise,resolve}; }
function fixture() {
  const elements=new Map<string,any>();
  const element=(id:string)=>{id=id.replace(/^#/, '');if(!elements.has(id))elements.set(id,{innerHTML:'',value:'recovery',checked:true,disabled:false,isConnected:true,classList:{add:jest.fn(),remove:jest.fn(),toggle:jest.fn()},insertAdjacentHTML:jest.fn(),querySelector:()=>({focus:jest.fn()}),querySelectorAll:()=>[],contains:()=>false,focus:jest.fn(),getClientRects:()=>[{}],remove:jest.fn()});return elements.get(id);};
  const api=jest.fn(),dialog=jest.fn(),timer=jest.fn(),openDialog=jest.fn(),releaseDialog=jest.fn();
  const context=vm.createContext({api,appDialog:dialog,openDialog,releaseDialog,esc:String,fmtDate:String,fmtBytes:(n:number)=>`${n} bytes`,toast:jest.fn(),setTimeout:timer,clearTimeout:jest.fn(),setView:jest.fn(),openRecoveryConnectionModal:jest.fn(),document:{body:element('body')},$:element,state:{role:'admin',pageData:{runs:[{id:'artifact',filename:'fixture.sql',databaseScope:'selected',databases:['fixture'],databaseConnectionId:'source'}]},connections:[{id:'source',name:'Production',host:'source',port:3306,engine:'mariadb'}],recoveryConnections:[]}});
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../public/operations.js'),'utf8'),context);
  const app=fs.readFileSync(path.join(__dirname,'../public/app.js'),'utf8');
  vm.runInContext(app.slice(app.indexOf('function closeRestoreModal('),app.indexOf('function renderRuns()')),context);
  return {api,dialog,timer,element,openDialog,releaseDialog,run:(code:string)=>vm.runInContext(code,context)};
}
const passedPreflight={passed:true,checks:[{id:'target',status:'pass',message:'fixture exists'}],targets:[],artifact:{checksum:'recorded',sha256:'ab'},freeSpace:{localBytes:10,requiredLocalBytes:1},safetyDump:{required:true,databases:['fixture'],keep:3},objects:{fixture:['items']}};
async function passPreflight(f:any){f.api.mockResolvedValueOnce(passedPreflight);await f.element('restore-preflight-run').onclick();}
const restoreCalls=(f:any)=>f.api.mock.calls.filter((call:any[])=>String(call[0]).endsWith('/restore'));
describe('guided artifact recovery UI',()=>{
  it('registers the guided dialog with the shared dialog manager and releases it on close',async()=>{
    const f=fixture();f.api.mockResolvedValue([]);
    await f.run("openRestoreModal('artifact')");
    const modal=f.element('restore-modal');
    expect(f.openDialog).toHaveBeenCalledWith(modal,expect.objectContaining({initialFocus:'.modal-close'}));
    const options=f.openDialog.mock.calls[0][1];
    options.onDismiss('escape');
    expect(modal.remove).toHaveBeenCalled();expect(f.releaseDialog).toHaveBeenCalledWith(modal);
  });
  it('registers the advanced restore dialog with the shared dialog manager',()=>{
    const f=fixture();f.run("openAdvancedRestoreModal('artifact')");
    expect(f.openDialog).toHaveBeenCalledWith(f.element('restore-modal'),expect.objectContaining({initialFocus:'.modal-close'}));
    f.run('closeRestoreModal()');expect(f.releaseDialog).toHaveBeenCalledWith(f.element('restore-modal'));
  });
  it('defaults to dedicated rehearsal and offers recovery configuration when absent',async()=>{
    const f=fixture();f.api.mockResolvedValue([]);await f.run("openRestoreModal('artifact')");
    expect(f.api).toHaveBeenCalledWith('/api/recovery/connections');
    expect(f.element('artifact-rehearsal-controls').innerHTML).toContain('Configure recovery server');
    expect(f.api.mock.calls.some(call=>call[0].endsWith('/restore'))).toBe(false);
  });
  it('starts only a rehearsal, then renders verification and cleanup evidence',async()=>{
    const f=fixture();f.run("guidedRestoreUi.generation=3");
    f.api.mockResolvedValueOnce({runId:'test'}).mockResolvedValueOnce({runId:'test',backupRunId:'artifact',recoveryConnectionId:'recovery',status:'warning',evidence:{verification:{tables:2},cleanupWarnings:['scratch cleanup failed']}});
    await f.run("startArtifactRehearsal('artifact',3)");
    expect(f.api.mock.calls[0][0]).toBe('/api/recovery/rehearsals');
    expect(JSON.parse(f.api.mock.calls[0][1].body)).toEqual({backupRunId:'artifact',recoveryConnectionId:'recovery'});
    expect(f.element('artifact-rehearsal-evidence').innerHTML).toContain('scratch cleanup failed');
    expect(f.timer).not.toHaveBeenCalled();
  });
  it('does not reopen or keep polling after the user closes the dialog',async()=>{
    const f=fixture(),request=deferred();f.api.mockReturnValue(request.promise);
    const pending=f.run("pollArtifactRehearsal('test',0)");f.run('closeRestoreModal()');
    request.resolve({runId:'test',status:'running'});await pending;
    expect(f.element('artifact-rehearsal-evidence').innerHTML).toBe('');
    expect(f.timer).not.toHaveBeenCalled();
  });
  it('describes terminal evidence as completed rather than queued',()=>{
    const f=fixture();f.run("renderArtifactRehearsal({runId:'test',status:'passed',evidence:{}})");
    expect(f.element('artifact-rehearsal-evidence').innerHTML).toContain('Verification completed');
    expect(f.element('artifact-rehearsal-evidence').innerHTML).not.toContain('queued');
    f.run("renderArtifactRehearsal({runId:'test',status:'warning',evidence:{cleanupWarnings:['cleanup failed']}})");
    expect(f.element('artifact-rehearsal-evidence').innerHTML).toContain('Completed with warnings');
  });
  it('does not start monitoring a late accepted rehearsal after dismissal',async()=>{
    const f=fixture(),request=deferred();f.api.mockReturnValue(request.promise);
    const pending=f.run("startArtifactRehearsal('artifact',0)");f.run('closeRestoreModal()');
    request.resolve({runId:'test'});await pending;
    expect(f.api).toHaveBeenCalledTimes(1);expect(f.timer).not.toHaveBeenCalled();
  });
  it('pre-selects restore as a new name when the backup has one database',()=>{
    const f=fixture();f.run("openAdvancedRestoreModal('artifact')");
    const html=f.element('modal-root').insertAdjacentHTML.mock.calls[0][1];
    expect(html).toMatch(/<option value="new" selected>/);
    expect(html).not.toMatch(/<option value="overwrite" selected>/);
    expect(html).toContain('id="restore-confirm-name"');
    expect(html).not.toContain('id="restore-confirm"');
  });
  it('never treats an old checked warning as production restore confirmation',async()=>{
    const f=fixture();f.run("openAdvancedRestoreModal('artifact')");
    f.element('restore-mode').value='overwrite';f.element('restore-confirm-name').value='fixture';f.element('restore-connection').value='staging';
    await passPreflight(f);f.dialog.mockResolvedValue(false);await f.element('restore-submit').onclick();
    expect(f.dialog).toHaveBeenCalledWith(expect.objectContaining({title:'Confirm production restore',danger:true}));
    expect(restoreCalls(f)).toEqual([]);
  });
  it('requires the typed target database name before an overwrite',async()=>{
    const f=fixture();f.run("openAdvancedRestoreModal('artifact')");
    f.element('restore-mode').value='overwrite';f.element('restore-confirm-name').value='wrong';
    await f.element('restore-submit').onclick();
    expect(f.run('toast').mock.calls.at(-1)).toEqual([expect.stringContaining('Type fixture'),true]);
    expect(f.dialog).not.toHaveBeenCalled();expect(f.api).not.toHaveBeenCalled();
  });
  it('refuses an overwrite of the source connection before asking',async()=>{
    const f=fixture();f.run("openAdvancedRestoreModal('artifact')");
    f.element('restore-mode').value='overwrite';f.element('restore-confirm-name').value='fixture';f.element('restore-connection').value='source';
    await f.element('restore-submit').onclick();
    expect(f.run('toast').mock.calls.at(-1)).toEqual([expect.stringContaining('source database'),true]);
    expect(f.dialog).not.toHaveBeenCalled();expect(f.api).not.toHaveBeenCalled();
  });
  it('sends the typed target name with an overwrite request',async()=>{
    const f=fixture();f.run("openAdvancedRestoreModal('artifact')");
    f.element('restore-mode').value='overwrite';f.element('restore-confirm-name').value=' fixture ';f.element('restore-connection').value='staging';
    await passPreflight(f);f.dialog.mockResolvedValue(true);f.api.mockResolvedValue({message:'Restored'});await f.element('restore-submit').onclick();
    expect(JSON.parse(restoreCalls(f)[0][1].body)).toEqual({connectionId:'staging',mode:'overwrite',confirmDatabaseName:'fixture'});
  });
  it('does not submit production restore if its dialog was dismissed during confirmation',async()=>{
    const f=fixture(),confirmation=deferred();f.run("openAdvancedRestoreModal('artifact')");
    f.element('restore-mode').value='overwrite';f.element('restore-confirm-name').value='fixture';f.element('restore-connection').value='staging';
    await passPreflight(f);f.dialog.mockReturnValue(confirmation.promise);const pending=f.element('restore-submit').onclick();f.run('closeRestoreModal()');confirmation.resolve(true);await pending;
    expect(f.dialog).toHaveBeenCalled();expect(restoreCalls(f)).toEqual([]);
  });
  it('submits only the explicitly confirmed production destination and mode',async()=>{
    const f=fixture();f.run("openAdvancedRestoreModal('artifact')");
    f.element('restore-mode').value='new';f.element('restore-database-name').value='recovered_copy';f.element('restore-connection').value='source';
    await passPreflight(f);f.dialog.mockResolvedValue(true);f.api.mockResolvedValue({message:'Restored'});await f.element('restore-submit').onclick();
    expect(f.api.mock.calls[0][0]).toBe('/api/runs/artifact/restore/preflight');
    expect(JSON.parse(f.api.mock.calls[0][1].body)).toEqual({connectionId:'source',mode:'new',databaseName:'recovered_copy'});
    expect(f.api.mock.calls[1][0]).toBe('/api/runs/artifact/restore');
    expect(JSON.parse(f.api.mock.calls[1][1].body)).toEqual({connectionId:'source',mode:'new',databaseName:'recovered_copy'});
  });
  it('keeps the restore button disabled until the preflight passes',async()=>{
    const f=fixture();f.run("openAdvancedRestoreModal('artifact')");
    const html=f.element('modal-root').insertAdjacentHTML.mock.calls[0][1];
    expect(html).toMatch(/id="restore-submit" disabled/);
    f.element('restore-mode').value='overwrite';f.element('restore-confirm-name').value='fixture';f.element('restore-connection').value='staging';
    await f.element('restore-submit').onclick();
    expect(f.run('toast').mock.calls.at(-1)).toEqual([expect.stringContaining('Run the preflight'),true]);
    expect(f.dialog).not.toHaveBeenCalled();expect(f.api).not.toHaveBeenCalled();
    await passPreflight(f);
    expect(f.api.mock.calls[0][0]).toBe('/api/runs/artifact/restore/preflight');
    expect(JSON.parse(f.api.mock.calls[0][1].body)).toEqual({connectionId:'staging',mode:'overwrite'});
    expect(f.element('restore-submit').disabled).toBe(false);
    expect(f.element('restore-preflight').innerHTML).toContain('Restore preflight passed');
    expect(f.element('restore-preflight').innerHTML).toContain('will be dumped and verified before the overwrite starts');
  });
  it('shows a failed preflight and keeps restore disabled',async()=>{
    const f=fixture();f.run("openAdvancedRestoreModal('artifact')");
    f.element('restore-mode').value='new';f.element('restore-database-name').value='fixture';f.element('restore-connection').value='staging';
    f.api.mockResolvedValueOnce({passed:false,checks:[{id:'target',status:'fail',message:'Database fixture already exists on Staging.'}],targets:[{database:'fixture',exists:true,sizeBytes:2048,tables:3,views:0,routines:0,triggers:0,events:0}],artifact:{checksum:'recorded'},freeSpace:{localBytes:null},safetyDump:{required:false},objects:{}});
    await f.element('restore-preflight-run').onclick();
    expect(f.element('restore-submit').disabled).toBe(true);
    expect(f.element('restore-preflight').innerHTML).toContain('Restore preflight failed');
    expect(f.element('restore-preflight').innerHTML).toContain('already exists on Staging');
    expect(f.element('restore-preflight').innerHTML).toContain('2048 bytes');
    f.dialog.mockResolvedValue(true);await f.element('restore-submit').onclick();
    expect(f.dialog).not.toHaveBeenCalled();expect(restoreCalls(f)).toEqual([]);
  });
  it('requires a new preflight after the destination changes',async()=>{
    const f=fixture();f.run("openAdvancedRestoreModal('artifact')");
    f.element('restore-mode').value='overwrite';f.element('restore-confirm-name').value='fixture';f.element('restore-connection').value='staging';
    await passPreflight(f);
    f.element('restore-connection').value='other';f.element('restore-connection').onchange();
    expect(f.element('restore-submit').disabled).toBe(true);
    f.dialog.mockResolvedValue(true);await f.element('restore-submit').onclick();
    expect(f.dialog).not.toHaveBeenCalled();expect(restoreCalls(f)).toEqual([]);
  });
});
