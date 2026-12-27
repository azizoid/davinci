local function finish(job)
    local project = assert(resolve:GetProjectManager():GetCurrentProject(), "Open a project first")
    local pool = project:GetMediaPool()
    assert(not bmd.fileexists(job.output), "DRT already exists. Run resume to verify it.")
    assert(bmd.fileexists(job.source), "Dialogue media is missing")
    local rate = tonumber(string.match(project:GetSetting("timelineFrameRate"), "[%d%.]+"))
    assert(rate and math.abs(rate - job.fps) < 0.005, "Open a project at " .. job.fps .. " fps and retry")
    local media = assert(pool:ImportMedia({job.source}), "Could not import dialogue media")[1]
    assert(media and media:GetClipProperty("File Path") == job.source, "Resolve linked unexpected media")
    local timeline = assert(pool:CreateEmptyTimeline(job.name .. " " .. os.time()), "Cannot create timeline")
    assert(project:SetCurrentTimeline(timeline), "Could not activate timeline")
    assert(project:GetCurrentTimeline():GetUniqueId() == timeline:GetUniqueId(), "Unexpected active timeline")
    for key, value in pairs({timelineResolutionWidth=job.width, timelineResolutionHeight=job.height}) do
        if tonumber(timeline:GetSetting(key)) ~= value then
            timeline:SetSetting("useCustomSettings", "1")
            timeline:SetSetting(key, tostring(value))
            assert(tonumber(timeline:GetSetting(key)) == value, "Resolve cannot match timeline dimensions")
        end
    end
    if job.preset then
        assert(project:ApplyFairlightPresetToCurrentTimeline(job.preset), "Missing Fairlight configuration preset " .. job.preset)
    end
    local origin = timeline:GetStartFrame()
    local clips = {}
    for i, part in ipairs(job.parts) do
        clips[i] = {mediaPoolItem=media, startFrame=part[1], endFrame=part[2], recordFrame=origin+part[3]}
    end
    local added = pool:AppendToTimeline(clips)
    assert(added and #added == #clips, "Resolve could not assemble all clips")
    for _, kind in ipairs({"video", "audio"}) do
        local items = timeline:GetItemListInTrack(kind, 1)
        assert(#items == #clips, "Unexpected clip count on " .. kind)
        table.sort(items, function(a,b) return a:GetStart() < b:GetStart() end)
        for i, item in ipairs(items) do
            local part = job.parts[i]
            -- GetSourceStartFrame can truncate 15852.999... to 15852 at 60 fps.
            -- drt_verify checks the serialized source In on both tracks instead.
            assert(item:GetStart() == origin + part[3] and item:GetDuration() == part[2] - part[1],
                "Timing mismatch on " .. kind .. " clip " .. i)
            if kind == "video" then
                if part[4] ~= 1 then
                    assert(item:SetProperties({ZoomX=part[4], ZoomY=part[4]}), "Cannot set framing")
                end
                assert(item:SetCDL(job.grade), "Cannot apply color correction to clip " .. i)
            end
        end
    end
    for _, chapter in ipairs(job.chapters) do
        timeline:AddMarker(chapter[1], "Blue", chapter[2], "", 1)
    end
    assert(timeline:Export(job.output, resolve.EXPORT_DRT), "Native DRT export failed")
    print("Exported " .. job.output)
end
