import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthUserProvider, useAuthUser } from '../src/gateway/auth';
const users = [
  { id: 101, name: 'Synthetic Alice', email: 'a@example.invalid', role: 'user', artifactTabIds: ['original'] },
  { id: 102, name: 'Synthetic Bob', email: 'b@example.invalid', role: 'user', artifactTabIds: ['second'] },
];
function Consumer() {
  const auth = useAuthUser()!;
  const [local, setLocal] = useState('fresh');
  return <><p data-testid="identity">{auth.user.name}</p><p data-testid="tabs">{auth.user.artifactTabIds?.join(',')}</p><p data-testid="local">{local}</p>
    <button onClick={() => { auth.setArtifactTabIds(['local preference']); setLocal('private first-account state'); }}>Edit local preference</button></>;
}
function Harness() {
  const [user, setUser] = useState(users[0]); const [render, setRender] = useState(0);
  return <><button onClick={() => setRender(render + 1)}>Same account render</button><button onClick={() => setUser(users[1])}>Switch account</button>
    <AuthUserProvider user={{ ...user }}><Consumer /></AuthUserProvider></>;
}
createRoot(document.getElementById('root')!).render(<Harness />);
