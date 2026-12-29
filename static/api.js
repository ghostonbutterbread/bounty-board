/* The only transport integration seam. Writes require an explicit capability.
 * See API_NEEDS.md; the endpoint and contract are proposals, not assumptions. */
window.BoardAPI = (() => {
  // A read whose connection broke is asked again: a network change (Wi-Fi, VPN, Tailscale) drops every request
  // under way, and one blip left "Could not load workspace data" until Refresh. Answers of any status count as
  // answers. Nothing else is repeated: a write may have been carried out before its connection broke.
  const AGAIN = [300, 1500]; // ms before the second and the third attempt
  async function read(url, options = {}, started) {
    if ((options.method || 'GET') !== 'GET') return fetch(url, options);
    for (let attempt = 0; ; attempt++) {
      try { return await (attempt === 0 && started || fetch(url, options)); }
      catch (error) {
        if (attempt >= AGAIN.length || error?.name === 'AbortError' || error?.name === 'TimeoutError' || options.signal?.aborted) throw error;
        await new Promise(resolve => setTimeout(resolve, AGAIN[attempt]));
        if (options.signal?.aborted) throw error;
      }
    }
  }
  async function request(url, options, started) {
    const response = await read(url, options, started);
    if (!response.ok) {
      const error = new Error(`Request failed (${response.status})`); error.status = response.status;
      try {error.code=(await response.json())?.error;} catch {}
      throw error;
    }
    return response.json();
  }
  function capability(data, name) {
    let cap = data?.capabilities?.[name];
    if (name === 'findingMetadata' && data?.capabilities?.finding_metadata === false) return null;
    if (name === 'findingMetadata' && data?.capabilities?.finding_metadata === true && Array.isArray(data.capabilities.finding_fields)) {
      const fields=data.capabilities.finding_fields;
      cap={enabled:true,method:'PATCH',url:'/api/finding',backend:'bbh',options:{}};
      if(fields.includes('severity')) cap.options.severity=['EXCEPTIONAL','CRITICAL','HIGH','MEDIUM','LOW','INFO','UNKNOWN'];
      if(fields.includes('status')) cap.options.status=Array.isArray(data.capabilities.finding_options?.status) ? data.capabilities.finding_options.status.map(String) : ['raw','confirmed','active','pending-review','dormant','novel','complete','archive'];
      if(fields.includes('duplicate_risk')) cap.options.duplicate_risk=['HIGH','MEDIUM','LOW','UNKNOWN'];
      cap.textFields=[];
      if(fields.includes('class_name')) cap.textFields.push('class');
      if(fields.includes('severity_rationale')) cap.textFields.push('severity_rationale');
      if(fields.includes('duplicate_risk_reason')) cap.textFields.push('duplicate_risk_reason');
    }
    if (!cap || cap.enabled !== true || cap.method !== 'PATCH' || typeof cap.url !== 'string') return null;
    try { const url = new URL(cap.url, location.origin); return url.origin === location.origin && /^https?:$/.test(url.protocol) ? cap : null; }
    catch { return null; }
  }
  async function write(data, name, body) {
    const cap = capability(data, name);
    if (!cap) throw new Error('Write capability unavailable');
    if(cap.backend==='bbh' && name==='findingMetadata') {
      // {field, value} for one field, or {patch: {field: value, ...}} for fields that change together.
      const field=body.field==='class'?'class_name':body.field, patch=body.patch || {[field]:body.value};
      const result=await request(cap.url,{method:'PATCH',headers:{'Content-Type':'application/json','X-Requested-With':'Bounty-Board'},body:JSON.stringify({family:body.family,program:body.program,lane:body.lane,fid:body.findingId,patch,expected_revision:body.expectedRevision,root_instance:body.rootInstance})});
      if(result?.finding?.fid!==body.findingId) throw new Error('Unverified finding');
      return {value:result.finding[field],finding:result.finding,revision:result.finding.metadata_revision,revisions:result.revisions};
    }
    const {family,program,expectedRevision,rootInstance,...legacyBody}=body;
    return request(cap.url, {method:'PATCH', headers:{'Content-Type':'application/json'}, body:JSON.stringify(legacyBody)});
  }
  function normalize(data) {
    for (const program of data.programs || []) for (const lane of program.lanes || []) {
      if (Array.isArray(lane.findings)) lane.findings = lane.findings.map(f => ({...f,id:f.id ?? f.fid,class:f.class ?? f.class_name}));
      if (Array.isArray(lane.reports)) lane.reports = lane.reports.map(r => ({...r,id:r.id ?? r.path,title:r.title ?? r.name}));
    }
    return data;
  }
  function report(program, lane, path, rootInstance) {
    const query = new URLSearchParams({family:program.family,program:program.name,lane,path,...(rootInstance ? {root_instance:rootInstance} : {})});
    return request(`/api/report?${query}`, {cache:'no-store'});
  }
  function observation(program, lane, path, rootInstance) {
    const query = new URLSearchParams({family:program.family,program:program.name,lane,path,...(rootInstance ? {root_instance:rootInstance} : {})});
    return request(`/api/map-observation?${query}`, {cache:'no-store'});
  }
  function rootInstance() { return request('/api/data?phase=identity', {cache:'no-store'}); }
  async function lane(program, laneName, rootInstance) {
    const query = new URLSearchParams({family:program.family,program:program.name,lane:laneName,root_instance:rootInstance});
    const result = await request(`/api/lane?${query}`, {cache:'no-store'});
    if (result?.lane) normalize({programs:[{lanes:[result.lane]}]});
    return result;
  }
  async function laneReports(program, laneName, rootInstance) {
    const query = new URLSearchParams({family:program.family,program:program.name,lane:laneName,root_instance:rootInstance});
    const result = await request(`/api/lane-reports?${query}`, {cache:'no-store'});
    if (result && Array.isArray(result.reports)) {
      const lane={reports:result.reports}; normalize({programs:[{lanes:[lane]}]}); result.reports=lane.reports;
    }
    return result;
  }
  // One large part of a lane ('map' or 'coverage') that a light load left out.
  function lanePart(program, laneName, part, rootInstance) {
    const query = new URLSearchParams({family:program.family,program:program.name,lane:laneName,part,root_instance:rootInstance});
    return request(`/api/lane-details?${query}`, {cache:'no-store'});
  }
  function collaboration(program, lane, path, payload, rootIdentity) {
    const query = new URLSearchParams({family:program.family,program:program.name,lane,path,root_identity:rootIdentity});
    const options=payload ? {method:'POST',headers:{'Content-Type':'application/json','X-Requested-With':'Bounty-Board'},body:JSON.stringify(payload),signal:AbortSignal.timeout(10000)} : {cache:'no-store',signal:AbortSignal.timeout(10000)};
    return request(`/api/collaboration?${query}`,options);
  }
  function collaborationRead(program,lane,path,rootIdentity,view,extra) {
    const query=new URLSearchParams({family:program.family,program:program.name,lane,path,root_identity:rootIdentity,...extra});
    return request(`/api/collaboration/${view}?${query}`,{cache:'no-store',signal:AbortSignal.timeout(10000)});
  }
  // The request index.html already made, for the first load only (it is the 'summary' one).
  function firstData(phase) {
    const started = phase==='summary' ? window.BoardFirstData : undefined;
    window.BoardFirstData = undefined;
    return started;
  }
  return { read, load: async (phase, rootInstance) => normalize(await request(phase && phase!=='summary' ? `/api/data?${new URLSearchParams({phase,...(rootInstance ? {root_instance:rootInstance} : {})})}` : '/api/data', {cache:'no-store',headers:{'X-Bounty-Board-Details':'defer',...(phase==='summary' ? {'X-Bounty-Board-Phase':'summary'} : {})}}, firstData(phase))), lane, laneReports, lanePart, rootInstance, report, observation, collaboration, collaborationRead, capability, write };
})();
