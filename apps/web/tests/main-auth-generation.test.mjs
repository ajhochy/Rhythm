import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return{promise,resolve};};
const flush=async()=>{for(let i=0;i<25;i++)await Promise.resolve();};
const compile=path=>ts.transpileModule(readFileSync(new URL(path,import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.React}}).outputText;

// Execute actual main authentication completion and actual user-refresh helper. Only DOM/views,
// composition and transport are synthetic; no sign-in credentials, stores or services are read.
test('main ignores an older account refresh that finishes after the newer sign-in',async()=>{
  const pending=[],renders=[],compositions=[];
  const refreshModule={exports:{}};
  new Function('module','exports','fetch',compile('../src/gateway/session-user.ts'))(refreshModule,refreshModule.exports,async()=>{
    const result=deferred();pending.push(result);return result.promise;
  });
  const React={createElement:(type,props,...children)=>({type,props:{...props,children}}),StrictMode:'StrictMode'};
  const imports={
    react:{default:React},'react-dom/client':{default:{createRoot:()=>({render:tree=>renders.push(tree)})}},
    './App':{App:'App'},'./components/WorkspaceAccessBoundary':{WorkspaceAccessBoundary:'WorkspaceAccessBoundary'},'./store':{FixtureProvider:'FixtureProvider'},
    './gateway':{composeGateway:options=>{compositions.push(options);return options;}},
    './gateway/mcp':{ensureRhythmMcp:async()=>{}},'./gateway/session-user':refreshModule.exports,
    './gateway/context':{GatewayProvider:'GatewayProvider'},'./gateway/auth':{AuthUserProvider:'AuthUserProvider',GoogleSignIn:'GoogleSignIn'},'./styles.css':{},
  };
  const code=compile('../src/main.tsx').replace('import.meta.env','__environment');
  const module={exports:{}};
  new Function('require','module','exports','window','document','__environment',code)(name=>{
    if(!(name in imports))throw new Error(`Unexpected main import ${name}`);return imports[name];
  },module,module.exports,{rhythmShell:{gateway:{apiBase:'https://local.invalid',engineBase:'https://engine.invalid',productionApiBase:'https://production.invalid'},auth:{}}},{getElementById:()=>({})},{VITE_RHYTHM_GATEWAY_MODE:'live'});
  const signIn=renders.at(-1).props.children[0];assert.equal(signIn.type,'GoogleSignIn');
  const userA={id:1,name:'Synthetic A',email:'a@example.invalid',role:'user'},userB={...userA,id:2,name:'Synthetic B'};
  signIn.props.onAuthenticated({sessionToken:'synthetic_a',user:userA});
  signIn.props.onAuthenticated({sessionToken:'synthetic_b',user:userB});
  assert.equal(pending.length,2);
  pending[1].resolve({ok:true,json:async()=>({user:userB})});await flush();
  assert.equal(compositions.length,1);assert.equal(compositions[0].taskToken,'synthetic_b');
  pending[0].resolve({ok:true,json:async()=>({user:userA})});await flush();
  assert.equal(compositions.length,1,'stale refresh must not replace active gateway/account');
  const provider=renders.at(-1).props.children[0].props.children[0];assert.equal(provider.type,'AuthUserProvider');assert.equal(provider.props.user.id,2);
});
