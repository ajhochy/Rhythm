import React from 'react';
import { createRoot } from 'react-dom/client';
import { ProjectSharing } from '../../src/components/ProjectSharing';
import { GatewayProvider } from '../../src/gateway/context';
import { AuthUserProvider } from '../../src/gateway/auth';
import { createLiveGateway } from '../../src/gateway';
import '../../src/styles.css';
import '../../src/components/SessionRail.css';
const root=createRoot(document.getElementById('sharing-root')!);
const project={id:'private-project',name:'Exact shared folder',ownerUserId:1};
const people=[{userId:2,name:'Retired Person',email:'retired@fixture.invalid'},{userId:3,name:'New Current Person',email:'new@fixture.invalid'}];
let release!:()=>void,firstPost=true;const held=new Promise<void>(resolve=>{release=resolve;});
const fetcher:typeof fetch=async(input,init)=>{
  if(init?.method==='POST'){
    if(firstPost){firstPost=false;await held;return Response.json([people[0]],{status:201});}
    return Response.json([people[1]],{status:201});
  }
  return Response.json(String(input).endsWith('/share-options')?people:[]);
};
const render=()=>{
  const gateway=createLiveGateway({apiBase:'http://127.0.0.1:4098',engineBase:'http://127.0.0.1:4097',expectedApiBase:'http://127.0.0.1:4098',expectedEngineBase:'http://127.0.0.1:4097',productionApiBase:'https://api.example.test',taskToken:'public-same-owner-fixture'},fetcher);
  root.render(<AuthUserProvider user={{id:1,name:'Actual owner',email:'owner@fixture.invalid',role:'admin'}}><GatewayProvider gateway={gateway}><ProjectSharing project={project}/></GatewayProvider></AuthUserProvider>);
};
Object.assign(window,{replaceSharingGateway:render,releaseRetiredSharing:()=>release()});render();
