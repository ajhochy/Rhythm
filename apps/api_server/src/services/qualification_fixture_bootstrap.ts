import { readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { getDb } from '../database/db';
import { AgentConfigsRepository, type AgentConfigInput } from '../repositories/agent_configs_repository';
import { WorkspaceRepository } from '../repositories/workspace_repository';
import { loadQualificationFixtureAuthority, qualificationSecondaryActorToken, qualificationSyntheticActorToken } from './qualification_fixture_authority';
import { projectAgentProfileAfterWrite } from './agent_profile_projection_service';
import { BACKFILL_MARKER } from './obsidian_scope_backfill';
/** Public identity/profile configuration, plus an opt-in disposable ordinary auth session. */
export function bootstrapQualificationFixture(phase:'seed'|'project'='seed'):void {
  const m=loadQualificationFixtureAuthority();if(!m)return;
  const db=getDb(),user=m.publicUserSeed;
  if(phase==='project'){
    if(!m.profileSeedPath)return;
    const profiles=JSON.parse(readFileSync(m.profileSeedPath,'utf8')).profiles as Array<{id:string}>;
    if(!Array.isArray(profiles) || profiles.length>16)throw new Error('qualification profiles invalid');
    const repo=new AgentConfigsRepository();
    // Reconcile current rows after boot backfills, including recovery boots.
    // Never restore the older seed body/revision over an operator's current row.
    for(const profile of profiles){
      const current=typeof profile.id==='string'?repo.getById(profile.id):null;
      if(!current)throw new Error('qualification profile projection missing');
      const outcome=projectAgentProfileAfterWrite(current,'recovery');
      const durable=db.prepare('SELECT projection_state,file_projected_revision FROM agent_profile_projections WHERE profile_id=?').get(current.id) as {projection_state:string;file_projected_revision:number}|undefined;
      if(outcome.kind!=='projected' || durable?.projection_state!=='projected' || durable.file_projected_revision!==current.revision)throw new Error('qualification profile projection unavailable');
    }
    return;
  }
  const prior=db.prepare('SELECT id,email,google_sub FROM users WHERE id=?').get(m.ownerUserId) as {id:number;email:string;google_sub:string}|undefined;
  if(prior && (prior.email!==user.email || prior.google_sub!==user.googleSub))throw new Error('qualification public identity differs');
  // Identity B's exact row (created by an earlier in-app account switch) is the only other permitted user.
  const second=m.secondaryActor?.publicUserSeed;
  if(m.syntheticActor && db.prepare('SELECT 1 FROM users WHERE id<>? AND NOT (id IS ? AND email IS ? AND google_sub IS ?) LIMIT 1')
    .get(m.ownerUserId,second?.id??null,second?.email??null,second?.googleSub??null))
    throw new Error('qualification synthetic actor found foreign user');
  db.prepare('INSERT OR IGNORE INTO users(id,name,email,google_sub,timezone) VALUES (?,?,?,?,?)').run(user.id,user.name,user.email,user.googleSub,user.timezone);
  chmodSync(m.dbPath,0o600);
  db.exec('CREATE TABLE IF NOT EXISTS qualification_fixture_bootstrap(source_revision TEXT PRIMARY KEY, profile_seed_digest TEXT)');
  if(!db.prepare('SELECT 1 FROM qualification_fixture_bootstrap WHERE source_revision=?').get(m.sourceRevision)){
    if(db.prepare('SELECT 1 FROM agent_sessions LIMIT 1').get())throw new Error('qualification bootstrap requires fresh session store');
    if(m.profileSeedPath){
      const seed=JSON.parse(readFileSync(m.profileSeedPath,'utf8')) as {profiles:Array<AgentConfigInput & {revision:number}>;preserveCapturedProfileSemantics?:boolean};
      const profiles=seed.profiles;
      const keys=['label','icon','enabled','isAgent','isManager','systemPrompt','allowedMcpsJson','allowedSkillsJson','corePermissionsJson','allowedDelegatesJson','modelProvider','modelId','ocAgent','sessionSelectable','schedulable','reasoningEffort','autoApproveActions'] as const;
      if(!Array.isArray(profiles) || profiles.length>16)throw new Error('qualification profiles invalid');
      const repo=new AgentConfigsRepository();
      for(const profile of profiles){
        if(!profile.id || !Number.isSafeInteger(profile.revision) || profile.revision<1)throw new Error('qualification profile revision invalid');
        const input=Object.fromEntries(keys.filter(k=>profile[k]!==undefined).map(k=>[k,profile[k]])) as unknown as AgentConfigInput;
        if(repo.getById(profile.id))repo.update(profile.id,input);else repo.insert({...input,id:profile.id});
        db.prepare('UPDATE agent_configs SET revision=? WHERE id=?').run(profile.revision,profile.id);
      }
      if(seed.preserveCapturedProfileSemantics===true)db.prepare('INSERT INTO schema_meta(key,value) VALUES (?,?) ON CONFLICT(key) DO NOTHING')
        .run(BACKFILL_MARKER,new Date().toISOString());
    }
    db.prepare('INSERT INTO qualification_fixture_bootstrap(source_revision) VALUES (?)').run(m.sourceRevision);
  }
  if(m.syntheticActor){
    const workspaceName=`[smoke] Qualification ${m.ownerId}`;
    const workspaces=db.prepare('SELECT id,name,created_by FROM workspaces').all() as Array<{id:number;name:string;created_by:number}>;
    const members=(db.prepare('SELECT workspace_id,user_id,role FROM workspace_members').all() as Array<{workspace_id:number;user_id:number;role:string}>)
      .filter(row=>!(second && row.user_id===second.id && row.role==='staff' && row.workspace_id===workspaces[0]?.id));
    if(workspaces.length===0 && members.length===0){
      // Use the ordinary constructor, including its admin membership, inside this private SQLite DB.
      db.transaction(()=>new WorkspaceRepository().create({name:workspaceName,createdBy:m.ownerUserId}))();
    }else if(workspaces.length!==1 || workspaces[0].name!==workspaceName || workspaces[0].created_by!==m.ownerUserId
      || members.length!==1 || members[0].workspace_id!==workspaces[0].id
      || members[0].user_id!==m.ownerUserId || members[0].role!=='admin'){
      throw new Error('qualification synthetic actor workspace membership invalid');
    }
    const token=qualificationSyntheticActorToken(m);
    // A launch always signs in A alone; identity B's session never survives a relaunch.
    if(second)db.prepare('DELETE FROM sessions WHERE token=? AND user_id=?').run(qualificationSecondaryActorToken(m),second.id);
    const rows=db.prepare('SELECT token,user_id,expires_at FROM sessions').all() as Array<{token:string;user_id:number;expires_at:string|null}>;
    if(rows.some(row=>row.token!==token || row.user_id!==m.ownerUserId || row.expires_at!==m.syntheticActor!.expiresAt))
      throw new Error('qualification synthetic actor found foreign auth session');
    if(rows.length===0)db.prepare('INSERT INTO sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)')
      .run(token,m.ownerUserId,new Date().toISOString(),m.syntheticActor.expiresAt);
  }
}
/**
 * Test-only account chooser behind the qualification fixture router: make A's or B's synthetic bearer a valid
 * session. Choosing B ensures B's exact user row, staff membership and session; choosing A drops B's session.
 * A's own session is never removed here, mirroring desktop logout, which leaves the server session intact.
 */
export function selectQualificationActorSession(actor:'A'|'B'):{userId:number} {
  const m=loadQualificationFixtureAuthority();
  if(!m?.syntheticActor)throw new Error('qualification synthetic actor absent');
  if(actor==='B' && !m.secondaryActor)throw new Error('qualification secondary actor absent');
  const db=getDb(),expiresAt=m.syntheticActor.expiresAt,now=new Date().toISOString();
  const tokenA=qualificationSyntheticActorToken(m),tokenB=m.secondaryActor?qualificationSecondaryActorToken(m):null;
  const second=m.secondaryActor?.publicUserSeed;
  const insertSession=db.prepare('INSERT OR IGNORE INTO sessions(token,user_id,created_at,expires_at) VALUES (?,?,?,?)');
  return db.transaction(()=>{
    if(actor==='A'){
      if(tokenB && second)db.prepare('DELETE FROM sessions WHERE token=? AND user_id=?').run(tokenB,second.id);
      insertSession.run(tokenA,m.ownerUserId,now,expiresAt);
      return {userId:m.ownerUserId};
    }
    const prior=db.prepare('SELECT email,google_sub FROM users WHERE id=?').get(second!.id) as {email:string;google_sub:string}|undefined;
    if(prior && (prior.email!==second!.email || prior.google_sub!==second!.googleSub))throw new Error('qualification secondary identity differs');
    db.prepare('INSERT OR IGNORE INTO users(id,name,email,google_sub,timezone) VALUES (?,?,?,?,?)')
      .run(second!.id,second!.name,second!.email,second!.googleSub,second!.timezone);
    const workspaces=new WorkspaceRepository(),workspace=workspaces.findForUser(m.ownerUserId);
    if(!workspace)throw new Error('qualification synthetic actor workspace membership invalid');
    workspaces.addMemberDirect(workspace.id,second!.id);
    insertSession.run(tokenB,second!.id,now,expiresAt);
    return {userId:second!.id};
  })();
}
