import { useEffect, useRef, useState } from 'react';
import { useGateway } from '../gateway/context';
import type { AgentProject, WorkspaceProjectMember, SessionGateway } from '../gateway/sessions';

/** Owner-only controls; current API authority remains the final decision. */
export function ProjectSharing({ project }: { project: AgentProject }) {
  const api = useGateway().domains.sessions;
  const identity = useRef({ api, generation: 0 });
  if (identity.current.api !== api) identity.current = { api, generation: identity.current.generation + 1 };
  return <ProjectSharingState key={`${project.id}:${identity.current.generation}`} project={project} api={api} />;
}

function ProjectSharingState({ project, api }: { project: AgentProject; api: SessionGateway | undefined }) {
  const [members, setMembers] = useState<WorkspaceProjectMember[]>([]);
  const [people, setPeople] = useState<WorkspaceProjectMember[]>([]);
  const [personId, setPersonId] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [refresh, setRefresh] = useState(0);
  const identity = useRef<object | null>(null);
  const inFlight = useRef(false);
  const select = useRef<HTMLSelectElement>(null);
  const [focusAfterSave, setFocusAfterSave] = useState(0);
  useEffect(() => { if (focusAfterSave && !saving) select.current?.focus(); }, [focusAfterSave, saving]);
  useEffect(() => {
    const current = {}; identity.current = current;
    setLoading(true); setError(''); setMembers([]); setPeople([]); setPersonId(''); setNotice('');
    if (!api?.projectMembers || !api.projectShareOptions) {
      setError('Project sharing is unavailable in this connection.'); setLoading(false);
      return () => { identity.current = null; };
    }
    void Promise.all([api.projectMembers(project.id), api.projectShareOptions(project.id)]).then(([nextMembers, nextPeople]) => {
      if (identity.current !== current) return;
      setMembers(nextMembers); setPeople(nextPeople);
    }).catch(failure => {
      if (identity.current === current) setError(failure instanceof Error ? failure.message : 'Sharing could not be loaded. Try again.');
    }).finally(() => { if (identity.current === current) setLoading(false); });
    return () => { identity.current = null; };
  }, [api, project.id, refresh]);
  const change = async (person: WorkspaceProjectMember, grant: boolean) => {
    if (inFlight.current || !api?.shareProject || !api.revokeProjectMember || !api.projectMembers) return;
    const current = identity.current;
    inFlight.current = true; setSaving(true); setError(''); setNotice('');
    try {
      let actual: WorkspaceProjectMember[];
      if (grant) actual = await api.shareProject(project.id, person.userId);
      else { await api.revokeProjectMember(project.id, person.userId); actual = await api.projectMembers(project.id); }
      if (identity.current !== current) return;
      setMembers(actual); setPersonId('');
      setNotice(grant ? `Project shared with ${person.name}.` : `Project access removed for ${person.name}.`);
      setFocusAfterSave(value => value + 1);
    } catch (failure) {
      if (identity.current === current) setError(failure instanceof Error ? failure.message : 'Access could not be changed. Refresh sharing to check the result.');
    } finally {
      inFlight.current = false;
      if (identity.current === current) setSaving(false);
    }
  };
  const available = people.filter(person => !members.some(member => member.userId === person.userId));
  const chosen = available.find(person => String(person.userId) === personId);
  return <section className="rail-project-sharing" aria-label={`Sharing for ${project.name}`} data-testid={`project-sharing-${project.id}`}>
    <h4>Project sharing</h4>
    <p>People you add can work in this folder. Chat history and Gallery records remain private. Sharing does not copy the folder to another Mac.</p>
    {loading ? <p role="status">Loading sharing…</p> : <>
      {members.length ? <ul>{members.map(person => <li key={person.userId}>
        <span><strong>{person.name}</strong><small>{person.email}</small></span>
        <button className="secondary-button" type="button" disabled={saving} onClick={() => void change(person, false)} aria-label={`Remove access for ${person.name}`} data-testid={`project-revoke-${person.userId}`}>Remove access</button>
      </li>)}</ul> : !error && <p>Only you have access.</p>}
      <form onSubmit={event => { event.preventDefault(); if (chosen) void change(chosen, true); }}>
        <label className="field">Share with<select ref={select} value={personId} onChange={event => setPersonId(event.target.value)} disabled={saving || !!error} data-testid="project-share-person">
          <option value="">Choose a person</option>{available.map(person => <option key={person.userId} value={person.userId}>{person.name} · {person.email}</option>)}
        </select></label>
        <button className="primary-button" type="submit" disabled={saving || !!error || !chosen} data-testid="project-share-submit">{saving ? 'Saving…' : 'Share project'}</button>
      </form>
      {!available.length && !error && <p>No other people are available to add.</p>}
    </>}
    {notice && <p role="status">{notice}</p>}
    {error && <div role="alert"><p>{error}</p><button className="secondary-button" type="button" disabled={saving} onClick={() => setRefresh(value => value + 1)}>Refresh sharing</button></div>}
  </section>;
}
