-- Launched explicitly from Workspace > Scripts. Only service this project.
local manager = resolve:GetProjectManager()
local projectID = assert(manager:GetCurrentProject(), "Open the target project first"):GetUniqueId()
local request = root .. "/.work/resolve-pending/request.lua"
local lastAttempt
local expires = os.time() + 4 * 60 * 60
local function handle()
    -- The private inbox contains a literal table, with no access to the
    -- application's environment. Never run the generated finish.lua here.
    local chunk = assert(loadfile(request))
    setfenv(chunk, {})
    local job = chunk()
    if job.attempt == lastAttempt then return end
    lastAttempt = job.attempt
    assert(type(job.slug) == "string" and job.slug:match("^[%w_%-\128-\255]+$"))
    assert(type(job.id) == "string" and job.id:match("^[%w_%-\128-\255]+$"))
    local projectPath = root .. "/projects/" .. job.slug .. "/"
    local directory = projectPath .. "edits/" .. job.id .. "/resolve/"
    job.source = directory .. "dialogue-" .. job.id:sub(-12) .. ".mov"
    if job.preset then
        assert(job.preset == "AI Edit - Dialogue Leveler")
        assert(job.media:match("^raw/[^/]+$") or job.media:match("^media/[%w_%-\128-\255]+/edit%.mov$"))
        assert(not job.media:find("/%.%.$") and not job.media:find("/%.$"))
        job.source = projectPath .. job.media
    end
    job.output = directory .. "timeline.drt"
    if not bmd.fileexists(job.output) then finish(job) end
end
print("AI Edit ready for this project")
while os.time() < expires and not bmd.fileexists(root .. "/.work/resolve-stop") do
    local project = manager:GetCurrentProject()
    if not project or project:GetUniqueId() ~= projectID then break end
    if bmd.fileexists(request) then
        local ok, err = pcall(handle)
        if not ok then print("AI Edit: " .. tostring(err)) end
    end
    bmd.wait(1)
end
print("AI Edit stopped")
