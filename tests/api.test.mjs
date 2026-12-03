import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {pbkdf2Sync} from 'node:crypto';
import * as auth from '../functions/api/auth.js';
import * as content from '../functions/api/content.js';
import * as projects from '../functions/api/projects.js';
import * as testimonials from '../functions/api/testimonials.js';
import {onRequest as middleware} from '../functions/api/_middleware.js';
import {defaults} from '../functions/_lib/content.js';
import {authorized,issueSession} from '../functions/_lib/auth.js';
function fixture(){const sql=new DatabaseSync(':memory:');sql.exec(readFileSync(new URL('../migrations/0001_cms.sql',import.meta.url),'utf8'));const objects=new Map(),salt=Buffer.alloc(16,3),password='Test-password-only-42';const env={ADMIN_USERNAME:'test-admin',ADMIN_PASSWORD_HASH:'pbkdf2$100000$'+salt.toString('base64url')+'$'+pbkdf2Sync(password,salt,100000,32,'sha256').toString('base64url'),SESSION_SECRET:'test-session-secret-not-production-123456789',DB:{prepare(text){const st=sql.prepare(text);let vals=[];return {bind(...v){vals=v;return this},async run(){return st.run(...vals)},async first(){return st.get(...vals)||null},async all(){return {results:st.all(...vals)}}}}},BUCKET:{async put(k,b,meta){objects.set(k,{body:b,httpMetadata:meta.httpMetadata})},async get(k){return objects.get(k)},async delete(k){objects.delete(k)}}};return {env,password,sql,objects};}
function request(path,method='GET',body,cookie){return new Request('https://example.com/api/'+path,{method,headers:{Origin:'https://example.com',...(cookie?{Cookie:cookie}:{})},...(body===undefined?{}:{body:body instanceof FormData?body:JSON.stringify(body)})});}
async function session(env,password){const r=await auth.onRequestPost({env,request:request('auth','POST',{username:env.ADMIN_USERNAME,password})});assert.equal(r.status,200);const set=r.headers.get('Set-Cookie');assert.match(set,/HttpOnly/);assert.match(set,/Secure/);assert.match(set,/SameSite=Strict/);return set.split(';')[0];}
test('auth: setup fails closed; password verification, cookies, forgery and rotation',async()=>{const {env,password}=fixture();assert.equal((await auth.onRequestGet({env:{},request:request('auth')})).status,200);assert.equal((await (await auth.onRequestGet({env:{},request:request('auth')})).json()).configured,false);assert.equal((await auth.onRequestPost({env:{},request:request('auth','POST',{})})).status,503);assert.equal((await auth.onRequestPost({env,request:request('auth','POST',{username:env.ADMIN_USERNAME,password:'wrong'})})).status,401);const c=await session(env,password);assert.equal(await authorized(request('auth','GET',undefined,c),env),true);assert.equal(await authorized(request('auth','GET',undefined,c+'x'),env),false);assert.equal(await authorized(request('auth','GET',undefined,c),{...env,SESSION_SECRET:'a-different-session-secret-123456789012'}),false);const changed={...env,ADMIN_PASSWORD_HASH:env.ADMIN_PASSWORD_HASH.replace(/.$/,'A')};assert.equal(await authorized(request('auth','GET',undefined,c),changed),false);const logout=await auth.onRequestPost({env,request:request('auth','POST',{action:'logout'},c)});assert.match(logout.headers.get('Set-Cookie'),/Max-Age=0/);});
test('login rate limit and cross-origin request rejection',async()=>{const {env}=fixture();for(let i=0;i<10;i++)assert.equal((await auth.onRequestPost({env,request:request('auth','POST',{username:'test-admin',password:'wrong'})})).status,401);assert.equal((await auth.onRequestPost({env,request:request('auth','POST',{username:'test-admin',password:'wrong'})})).status,429);let called=false;const r=await middleware({request:new Request('https://example.com/api/content',{method:'POST',headers:{Origin:'https://attacker.example'}}),next:async()=>{called=true;return new Response('bad')}});assert.equal(r.status,403);assert.equal(called,false);});
test('content persistence, protected updates and static banner paths', async () => {
    const {env, password, objects} = fixture();
    const heroImage = '/media/banner.png';
    const contentForm = (overrides = {}) => {
        const form = new FormData();
        form.set('content', JSON.stringify({...defaults, heroTitle: 'Updated headline', heroImage, ...overrides}));
        return form;
    };

    const form = contentForm();
    assert.equal((await content.onRequestPost({env, request: request('content', 'POST', form)})).status, 403);
    const cookie = await session(env, password);

    const upload = contentForm({heroTitle: 'Rejected upload'});
    upload.set('banner', new File(['photo-bytes'], 'banner.png', {type: 'image/png'}));
    const rejectedUpload = await content.onRequestPost({env, request: request('content', 'POST', upload, cookie)});
    assert.equal(rejectedUpload.status, 400);
    assert.match((await rejectedUpload.json()).error, /\/media\/.*path/);

    const savedResponse = await content.onRequestPost({env, request: request('content', 'POST', form, cookie)});
    assert.equal(savedResponse.status, 200);
    const saved = await (await content.onRequestGet({env})).json();
    assert.equal(saved.heroTitle, 'Updated headline');
    assert.equal(saved.heroImage, heroImage);
    assert.equal(objects.size, 0);

    const invalid = contentForm({heroTitle: 'Rejected change', indiaPhone: 'javascript:alert(1)'});
    assert.equal((await content.onRequestPost({env, request: request('content', 'POST', invalid, cookie)})).status, 400);
    assert.deepEqual(await (await content.onRequestGet({env})).json(), saved);
});
test('project and testimonial drafts are private, published entries show, deletion works',async()=>{const {env,password}=fixture(),c=await session(env,password);const pf=new FormData();pf.set('title','Draft project');pf.set('description','Project details');assert.equal((await projects.onRequestPost({env,request:request('projects','POST',pf,c)})).status,200);assert.equal((await (await projects.onRequestGet({env,request:request('projects')})).json()).length,0);assert.equal((await projects.onRequestGet({env,request:request('projects?admin')})).status,401);const tr={id:'t1',name:'Client',quote:'Client feedback',published:false};assert.equal((await testimonials.onRequestPost({env,request:request('testimonials','POST',tr,c)})).status,200);assert.equal((await (await testimonials.onRequestGet({env,request:request('testimonials')})).json()).length,0);await testimonials.onRequestPost({env,request:request('testimonials','POST',{...tr,published:true},c)});assert.equal((await (await testimonials.onRequestGet({env,request:request('testimonials')})).json()).length,1);assert.equal((await testimonials.onRequestDelete({env,request:request('testimonials','DELETE',{id:'t1'})})).status,403);await testimonials.onRequestDelete({env,request:request('testimonials','DELETE',{id:'t1'},c)});assert.equal((await (await testimonials.onRequestGet({env,request:request('testimonials')})).json()).length,0);});
