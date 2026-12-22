const crypto = require('crypto');
const API = 'https://fantasysports.yahooapis.com/fantasy/v2';
const AUTH = 'https://api.login.yahoo.com/oauth2/request_auth';
const TOKEN = 'https://api.login.yahoo.com/oauth2/get_token';

function config() {
  const { YAHOO_CLIENT_ID, YAHOO_CLIENT_SECRET, YAHOO_COOKIE_SECRET, YAHOO_REDIRECT_URI } = process.env;
  if (!YAHOO_CLIENT_ID || !YAHOO_CLIENT_SECRET || !YAHOO_COOKIE_SECRET || !YAHOO_REDIRECT_URI) throw new Error('Yahoo connection is not configured in Vercel yet.');
  return { clientId: YAHOO_CLIENT_ID, clientSecret: YAHOO_CLIENT_SECRET, cookieSecret: YAHOO_COOKIE_SECRET, redirectUri: YAHOO_REDIRECT_URI };
}
function key(secret) { return crypto.createHash('sha256').update(secret).digest(); }
function encrypt(value, secret) {
  const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', key(secret), iv);
  const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map(x => x.toString('base64url')).join('.');
}
function decrypt(value, secret) {
  try { const [iv, tag, body] = value.split('.').map(x => Buffer.from(x, 'base64url')); const decipher = crypto.createDecipheriv('aes-256-gcm', key(secret), iv); decipher.setAuthTag(tag); return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8'); } catch { return ''; }
}
function cookies(req) { return Object.fromEntries(String(req.headers.cookie || '').split(';').map(s => s.trim()).filter(Boolean).map(s => { const i=s.indexOf('='); return [s.slice(0,i), decodeURIComponent(s.slice(i+1))]; })); }
function setCookie(res, name, value, maxAge, secure) { const header = `${name}=${encodeURIComponent(value)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAge}`; const previous = res.getHeader('Set-Cookie'); res.setHeader('Set-Cookie', previous ? [...(Array.isArray(previous) ? previous : [previous]), header] : header); }
function objects(value, out = []) { if (!value || typeof value !== 'object') return out; if (!Array.isArray(value)) out.push(value); for (const child of Array.isArray(value) ? value : Object.values(value)) objects(child, out); return out; }
async function tokenRequest(body, cfg) {
  const response = await fetch(TOKEN, { method:'POST', headers:{ Authorization:`Basic ${Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString('base64')}`, 'Content-Type':'application/x-www-form-urlencoded' }, body:new URLSearchParams(body) });
  const data = await response.json(); if (!response.ok) throw new Error('Yahoo token request failed.'); return data;
}
async function yahooGet(path, accessToken) {
  const response = await fetch(`${API}${path}${path.includes('?') ? '&' : '?'}format=json`, { headers:{ Authorization:`Bearer ${accessToken}`, Accept:'application/json' } });
  const data = await response.json(); if (!response.ok) throw new Error('Yahoo Fantasy API request failed. Check API approval and permissions.'); return data;
}
async function freshAccess(req, res, cfg) {
  const session = JSON.parse(decrypt(cookies(req).yahoo_session || '', cfg.cookieSecret) || '{}');
  if (!session.refreshToken) throw new Error('Connect your Yahoo account first.');
  const data = await tokenRequest({ grant_type:'refresh_token', refresh_token:session.refreshToken, redirect_uri:cfg.redirectUri }, cfg);
  const refreshToken = data.refresh_token || session.refreshToken;
  setCookie(res, 'yahoo_session', encrypt(JSON.stringify({ refreshToken }), cfg.cookieSecret), 60*60*24*30, true);
  return data.access_token;
}
function sendError(res, error) { const message=error.message||'Yahoo connection failed.'; const status=/not configured|Connect your Yahoo/i.test(message)?400:502; return res.status(status).json({ error:message }); }

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control','no-store');
  try {
    const cfg=config(), action=String(req.query.action||'');
    if (action==='connect') {
      const state=crypto.randomBytes(24).toString('base64url');
      setCookie(res,'yahoo_state',state,600,true);
      const url=new URL(AUTH); url.searchParams.set('client_id',cfg.clientId); url.searchParams.set('redirect_uri',cfg.redirectUri); url.searchParams.set('response_type','code'); url.searchParams.set('scope','fspt-r'); url.searchParams.set('state',state);
      return res.redirect(302,url.toString());
    }
    if (action==='callback') {
      const cookie=cookies(req), state=String(req.query.state||''), code=String(req.query.code||'');
      setCookie(res,'yahoo_state','',0,true);
      if (!state || state!==cookie.yahoo_state || !code) return res.status(400).send('Yahoo sign-in could not be verified. Return to Sunday Scout and try again.');
      const data=await tokenRequest({ grant_type:'authorization_code', code, redirect_uri:cfg.redirectUri },cfg);
      if (!data.refresh_token) throw new Error('Yahoo did not provide a refresh token.');
      setCookie(res,'yahoo_session',encrypt(JSON.stringify({refreshToken:data.refresh_token}),cfg.cookieSecret),60*60*24*30,true);
      return res.redirect(302,'/?league=yahoo-connected');
    }
    if (action==='disconnect') { setCookie(res,'yahoo_session','',0,true); return res.status(200).json({ok:true}); }
    if (req.method!=='GET') { res.setHeader('Allow','GET'); return res.status(405).json({error:'Use GET.'}); }
    const access=await freshAccess(req,res,cfg);
    if (action==='leagues') {
      const data=await yahooGet('/users;use_login=1/games;game_codes=nfl/leagues',access);
      const leagues=[...new Map(objects(data).filter(x=>x.league_key).map(x=>[x.league_key,{leagueKey:String(x.league_key),name:String(x.name||x.league_name||'Yahoo league')}])).values()];
      return res.status(200).json({leagues});
    }
    if (action==='rosters') {
      const key=String(req.query.leagueKey||''); if(!/^\d+\.l\.\d+$/.test(key)) return res.status(400).json({error:'Choose a valid Yahoo league.'});
      const data=await yahooGet(`/league/${encodeURIComponent(key)}/teams`,access);
      const teams=[...new Map(objects(data).filter(x=>x.team_key).map(x=>[x.team_key,{teamKey:String(x.team_key),name:String(x.name||'Yahoo team')}])).values()];
      const rosters=await Promise.all(teams.map(async team=>{const roster=await yahooGet(`/team/${encodeURIComponent(team.teamKey)}/roster/players`,access);const names=[...new Set(objects(roster).filter(x=>x.player_id).map(x=>{const n=x.name;return typeof n==='string'?n:(n?.full||[n?.first,n?.last].filter(Boolean).join(' '));}).filter(Boolean))];return {team:team.name,names};}));
      return res.status(200).json({leagueKey:key,rosters,rosteredNames:[...new Set(rosters.flatMap(x=>x.names))]});
    }
    return res.status(400).json({error:'Choose action=connect, leagues, rosters, or disconnect.'});
  } catch(error) { return sendError(res,error); }
};
