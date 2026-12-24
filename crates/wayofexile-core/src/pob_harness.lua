local woex_runtime = __woex_runtime_dir():gsub("\\", "/")
local woex_scratch = __woex_scratch_dir():gsub("\\", "/")
local woex_debug = os.getenv("WAYOFEXILE_POB_DEBUG") == "1"
arg = {}

local function woex_prepend_path(current, entries)
	local out = table.concat(entries, ";")
	if current and current ~= "" then
		return out .. ";" .. current
	end
	return out
end

package.path = woex_prepend_path(package.path, {
	woex_runtime .. "/?.lua",
	woex_runtime .. "/lua/?.lua",
	woex_runtime .. "/lua/?/init.lua",
})
package.cpath = woex_prepend_path(package.cpath, {
	woex_runtime .. "/?.dll",
	woex_runtime .. "/lua/?.dll",
})

local real_require = require
function require(name)
	if name == "lcurl.safe" or name == "lcurl" then
		return nil
	end
	return real_require(name)
end

local callbackTable = {}
local mainObject

local function runCallback(name, ...)
	if callbackTable[name] then
		return callbackTable[name](...)
	elseif mainObject and mainObject[name] then
		return mainObject[name](mainObject, ...)
	end
end

function SetCallback(name, func)
	callbackTable[name] = func
end

function GetCallback(name)
	return callbackTable[name]
end

function SetMainObject(obj)
	mainObject = obj
end

local drawColor = { 1, 1, 1, 1 }

function NewImageHandle()
	return {
		Load = function() end,
		Unload = function() end,
		IsValid = function() return false end,
		IsLoading = function() return false end,
		SetLoadingPriority = function() end,
		ImageSize = function() return 1, 1 end,
	}
end

function NewArtHandle()
	return NewImageHandle()
end

function Texture()
	return NewImageHandle()
end

function GetScreenSize() return 1920, 1080 end
function GetScreenScale() return 1.0 end
function GetVirtualScreenSize() return 1920, 1080 end
function SetClearColor() end
function SetDrawLayer() end
function SetViewport() end
function SetDrawColor(r, g, b, a)
	drawColor = { r or 1, g or 1, b or 1, a or 1 }
end
function GetDrawColor()
	return drawColor[1], drawColor[2], drawColor[3], drawColor[4]
end
function SetBlendMode() end
function DrawImage() end
function DrawImageQuad() end
function DrawString() end
function DrawStringWidth(size, font, text)
	return #tostring(text or "") * (size or 14) * 0.5
end
function DrawStringCursorIndex() return 0 end
function StripEscapes(text)
	return (tostring(text or ""):gsub("%^%d", ""):gsub("%^x%x%x%x%x%x%x", ""))
end
function RenderInit() end
function GetAsyncCount() return 0 end
function SetWindowTitle() end
function GetCursorPos() return 0, 0 end
function SetCursorPos() end
function ShowCursor() end
function IsKeyDown() return false end
function Copy() end
function Paste() return "" end
function GetCloudProvider() return nil end
function SetDPIScaleOverridePercent() end
function GetDPIScaleOverridePercent() return 100 end
function GetScriptPath() return woex_runtime end
function GetRuntimePath() return woex_runtime end
function GetWorkDir() return woex_runtime end
function SetWorkDir() end
function GetUserPath() return woex_scratch .. "/" end
function GetTime() return __woex_time_ms() end
function Inflate(data) return __woex_inflate(data) end
function Deflate(data, gzip) return __woex_deflate(data, gzip) end
function MakeDir(path) return __woex_make_dir(path) end
function RemoveDir() return true end
function LaunchSubScript() return nil end
function AbortSubScript() end
function IsSubScriptRunning() return false end
function SpawnProcess() end
function OpenURL() end
function SetProfiling() end
function TakeScreenshot() end
function Restart() end
function Exit() end
function SetForeground() end
function ConClear() end
function ConExecute() end
function ConPrintTable() end
function ConPrintf(fmt, ...)
	if woex_debug then
		local ok, msg = pcall(string.format, tostring(fmt), ...)
		io.stderr:write("[pob2] " .. (ok and msg or tostring(fmt)) .. "\n")
	end
end

function NewFileSearch(spec, dirsOnly)
	local entries = __woex_list_dir(spec, dirsOnly and true or false)
	if not entries or #entries == 0 then
		return nil
	end
	local idx = 1
	local handle = {}
	function handle:GetFileName()
		return entries[idx] and entries[idx].name or ""
	end
	function handle:GetFullFileName()
		return entries[idx] and entries[idx].fullPath or ""
	end
	function handle:GetFileModifiedTime()
		return entries[idx] and entries[idx].modified or 0
	end
	function handle:NextFile()
		idx = idx + 1
		return idx <= #entries
	end
	return handle
end

function LoadModule(fileName, ...)
	if not fileName:match("%.lua$") then
		fileName = fileName .. ".lua"
	end
	local func, err = loadfile(fileName)
	if func then
		return func(...)
	end
	error("LoadModule() error loading '" .. fileName .. "': " .. tostring(err))
end

function PLoadModule(fileName, ...)
	if not fileName:match("%.lua$") then
		fileName = fileName .. ".lua"
	end
	local func, err = loadfile(fileName)
	if func then
		return PCall(func, ...)
	end
	return "PLoadModule() error loading '" .. fileName .. "': " .. tostring(err)
end

function PCall(func, ...)
	local ret = { pcall(func, ...) }
	if ret[1] then
		table.remove(ret, 1)
		return nil, unpack(ret)
	end
	return ret[2]
end

local launchChunk, launchErr = loadfile("Launch.lua")
if not launchChunk then
	error("Failed to load Launch.lua: " .. tostring(launchErr))
end
launchChunk()

if launch then
	launch.CheckForUpdate = function() end
	launch.devMode = false
end

runCallback("OnInit")
if launch and launch.promptMsg then
	error("PoB2 startup failed: " .. StripEscapes(launch.promptMsg))
end
if launch then
	launch.devMode = true
	launch.main.disableDevAutoSave = true
end
runCallback("OnFrame")
if launch and launch.promptMsg then
	error("PoB2 frame init failed: " .. StripEscapes(launch.promptMsg))
end

local dkjson = require("dkjson")

local function woex_num(val)
	local n = tonumber(val)
	if not n or n ~= n or n == math.huge or n == -math.huge then
		return 0
	end
	return n
end

local function woex_skill_label(group, idx)
	if group.label and group.label ~= "" then
		return tostring(group.label)
	end
	if group.displayLabel and group.displayLabel ~= "" then
		return StripEscapes(group.displayLabel)
	end
	if group.gemList then
		for _, gem in ipairs(group.gemList) do
			if gem.enabled ~= false and gem.gemData and not gem.gemData.grantedEffect.support then
				return tostring(gem.nameSpec or gem.gemData.name or ("Group " .. idx))
			end
		end
	end
	return "Group " .. idx
end

local function woex_combined_dps(out)
	local base = woex_num(out.CombinedDPS)
	local minion = out.Minion and woex_num(out.Minion.CombinedDPS) or 0
	return base + minion
end

local function woex_effective_weapon_set(b)
	if b.calcsTab and b.calcsTab.mainEnv and b.calcsTab.mainEnv.weaponSet then
		return tonumber(b.calcsTab.mainEnv.weaponSet) or 1
	end
	if b.itemsTab and b.itemsTab.activeItemSet and b.itemsTab.activeItemSet.weaponSet then
		return tonumber(b.itemsTab.activeItemSet.weaponSet) or 1
	end
	return 1
end

local function woex_resist_cap(out, elem)
	local res = woex_num(out[elem .. "Resist"])
	local missingRaw = out["Missing" .. elem .. "Resist"]
	if missingRaw == nil then
		return 75, math.max(0, 75 - res)
	end
	local missing = math.max(0, woex_num(missingRaw))
	local cap = res + missing
	if cap <= 0 and res <= 0 and missing == 0 then
		cap = 75
	end
	return cap, missing
end

local function woex_build_summary(b, source, skillsOnly)
	local out = (b.calcsTab and b.calcsTab.mainOutput) or {}
	local minionOut = out.Minion or {}
	local mainEnv = b.calcsTab and b.calcsTab.mainEnv
	local mainSkill = mainEnv and mainEnv.player and mainEnv.player.mainSkill
	local isAttack = (mainSkill and mainSkill.skillFlags and mainSkill.skillFlags.attack) and true or false
	local skills = {}
	local mainGroup = tonumber(b.mainSocketGroup) or 1
	local activeSkillName = ""
	if b.skillsTab and b.skillsTab.socketGroupList then
		for idx, group in ipairs(b.skillsTab.socketGroupList) do
			local label = woex_skill_label(group, idx)
			local active = idx == mainGroup
			if active then
				activeSkillName = label
			end
			table.insert(skills, {
				index = idx,
				label = label,
				enabled = group.enabled ~= false,
				active = active,
			})
		end
	end
	if activeSkillName == "" and mainSkill and mainSkill.activeEffect and mainSkill.activeEffect.grantedEffect then
		activeSkillName = tostring(mainSkill.activeEffect.grantedEffect.name or "")
	end
	if skillsOnly then
		return { runtimeVersion = tostring(launch.versionNumber), skillGroups = skills }
	end
	local weaponSet = woex_effective_weapon_set(b)
	local weaponSetCount = 2
	if b.itemsTab and b.itemsTab.GetWeaponSetCount then
		weaponSetCount = tonumber(b.itemsTab:GetWeaponSetCount()) or 2
	end
	local skillsDps = {}
	local totalGemDps = 0
	local totalGemDpsIncomplete = false
	local calcsMod = b.calcsTab and b.calcsTab.calcs
	local okMisc, calcFunc = pcall(function()
		return b.calcsTab and b.calcsTab.GetMiscCalculator and b.calcsTab:GetMiscCalculator()
	end)
	if b.skillsTab and b.skillsTab.socketGroupList then
		for idx, group in ipairs(b.skillsTab.socketGroupList) do
			local supports = {}
			local activeGems = {}
			if group.gemList then
				for _, gem in ipairs(group.gemList) do
					if gem.enabled ~= false and gem.gemData and gem.gemData.grantedEffect then
						local gemName = tostring(gem.nameSpec or gem.gemData.name or "")
						if gem.gemData.grantedEffect.support then
							if gemName ~= "" then
								table.insert(supports, gemName)
							end
						else
							table.insert(activeGems, gem)
						end
					end
				end
			end
			local mainIdx = tonumber(group.mainActiveSkill) or 1
			local activeSkill
			if type(group.displaySkillList) == "table" and #group.displaySkillList > 0 then
				activeSkill = group.displaySkillList[mainIdx] or group.displaySkillList[1]
			end
			local activeGem
			if not activeSkill and #activeGems > 0 then
				activeGem = activeGems[mainIdx] or activeGems[1]
			end
			if activeSkill or activeGem then
				local label = woex_skill_label(group, idx)
				local groupEnabled = group.enabled ~= false
				local includeInFull = group.includeInFullDPS and true or false
				local calcWsRaw
				if b.skillsTab.GetSocketGroupWeaponSet then
					local okWs, wsVal = pcall(function()
						return b.skillsTab:GetSocketGroupWeaponSet(group)
					end)
					if okWs then
						calcWsRaw = tonumber(wsVal)
					end
				end
				if not calcWsRaw then
					calcWsRaw = tonumber(group.usingSkillSet)
				end
				local calcWs = (calcWsRaw and calcWsRaw >= 1 and calcWsRaw <= 3) and calcWsRaw or nil
				local inAllWs = false
				if b.skillsTab.IsSocketGroupInAllWeaponSets then
					local okAll, allVal = pcall(function()
						return b.skillsTab:IsSocketGroupInAllWeaponSets(group)
					end)
					if okAll and allVal then
						inAllWs = true
					end
				end
				local groupWs = (not inAllWs and calcWs) and calcWs or nil
				local sOut
				local calculated = false
				if groupEnabled then
					if idx == mainGroup and (not calcWs or calcWs == weaponSet) then
						sOut = out
						calculated = type(sOut) == "table"
						if not activeSkill and mainSkill and mainSkill.socketGroup == group then
							activeSkill = mainSkill
						end
					elseif (not activeSkill or (calcWs and calcWs ~= weaponSet)) and calcsMod and type(calcsMod.initEnv) == "function" and type(calcsMod.perform) == "function" then
						local override = { mainSocketGroup = idx }
						if calcWs then
							override.weaponSet = calcWs
						end
						local okEnv, sEnv = pcall(function()
							local e = calcsMod.initEnv(b, "CALCULATOR", override)
							if e and e.player then
								e.triggerSourceCache = {}
								calcsMod.perform(e, true)
							end
							return e
						end)
						if okEnv and type(sEnv) == "table" and sEnv.player and type(sEnv.player.output) == "table" then
							sOut = sEnv.player.output
							calculated = true
							if sEnv.player.mainSkill and sEnv.player.mainSkill.socketGroup == group then
								activeSkill = sEnv.player.mainSkill
							end
						end
					elseif okMisc and type(calcFunc) == "function" then
						local override = { mainSocketGroup = idx }
						if calcWs then
							override.weaponSet = calcWs
						end
						local okSkill, resOut = pcall(function()
							return calcFunc(override, false, nil, true)
						end)
						if okSkill and type(resOut) == "table" then
							sOut = resOut
							calculated = true
						end
					end
					if not calculated then
						totalGemDpsIncomplete = true
					end
				end
				local activeEffect = activeSkill and activeSkill.activeEffect
				local srcInstance = activeEffect and activeEffect.srcInstance
				local grantedEffect = activeEffect and activeEffect.grantedEffect
				local skillName
				if grantedEffect and grantedEffect.name and grantedEffect.name ~= "" then
					skillName = tostring(grantedEffect.name)
				elseif srcInstance and srcInstance.nameSpec and srcInstance.nameSpec ~= "" then
					skillName = tostring(srcInstance.nameSpec)
				elseif activeGem then
					skillName = tostring(activeGem.nameSpec or (activeGem.gemData and activeGem.gemData.name) or label)
				else
					skillName = label
				end
				if skillName == "" then
					skillName = label
				end
				local gemLevel = (srcInstance and tonumber(srcInstance.level)) or (activeGem and tonumber(activeGem.level)) or nil
				local gemQuality = (srcInstance and tonumber(srcInstance.quality)) or (activeGem and tonumber(activeGem.quality)) or nil
				local mOut = sOut or {}
				local entryCombined = woex_combined_dps(mOut)
				local entryDot = woex_num(mOut.TotalDotDPS ~= nil and mOut.TotalDotDPS or mOut.TotalDot)
				local entryMinion = mOut.Minion and woex_num(mOut.Minion.CombinedDPS) or 0
				if groupEnabled and calculated and entryCombined > 0 then
					totalGemDps = totalGemDps + entryCombined
				end
				table.insert(skillsDps, {
					index = idx,
					name = skillName,
					label = label,
					enabled = groupEnabled,
					calculated = calculated,
					active = idx == mainGroup,
					includeInFullDps = includeInFull,
					weaponSet = groupWs,
					level = gemLevel,
					quality = gemQuality,
					supports = supports,
					combinedDps = entryCombined,
					hitDps = woex_num(mOut.TotalDPS),
					dotDps = entryDot,
					minionDps = entryMinion,
					averageDamage = woex_num(mOut.AverageDamage),
					speed = woex_num(mOut.Speed),
					critChance = woex_num(mOut.CritChance),
					hitChance = woex_num(mOut.HitChance),
					manaCost = woex_num(mOut.ManaCost),
					dpsSharePct = 0,
				})
			end
		end
	end
	if totalGemDps > 0 then
		for _, entry in ipairs(skillsDps) do
			if entry.enabled and entry.calculated and entry.combinedDps > 0 then
				entry.dpsSharePct = entry.combinedDps / totalGemDps * 100
			end
		end
	end
	local bossMode = ""
	if b.configTab and b.configTab.input and b.configTab.input.enemyIsBoss then
		bossMode = tostring(b.configTab.input.enemyIsBoss)
	end
	local minionDps = woex_num(minionOut.CombinedDPS)
	local combined = woex_combined_dps(out)
	local fullDps = woex_num(out.FullDPS)
	local dpsMetricLabel = fullDps > 0 and "Full DPS" or (#_G.__woex_advisor.focus_names() > 0 and "Full DPS (unavailable)" or "Combined DPS")
	local fireCap, missingFire = woex_resist_cap(out, "Fire")
	local coldCap, missingCold = woex_resist_cap(out, "Cold")
	local lightCap, missingLight = woex_resist_cap(out, "Lightning")
	local chaosCap = woex_resist_cap(out, "Chaos")
	return {
		runtimeVersion = tostring((launch and launch.versionNumber) or "?"),
		source = tostring(source or ""),
		activeSkillName = activeSkillName,
		mainSocketGroup = mainGroup,
		skillGroups = skills,
		weaponSet = weaponSet,
		weaponSetCount = weaponSetCount,
		bossMode = bossMode,
		computedTsMs = 0,
		dpsMetricLabel = dpsMetricLabel,
		combinedDps = combined,
		totalDps = woex_num(out.TotalDPS),
		totalGemDps = totalGemDps,
		totalGemDpsIncomplete = totalGemDpsIncomplete,
		skillsDps = skillsDps,
		hitDps = woex_num(out.TotalDPS),
		dotDps = woex_num(out.TotalDotDPS ~= nil and out.TotalDotDPS or out.TotalDot),
		fullDps = fullDps,
		averageDamage = woex_num(out.AverageDamage),
		speed = woex_num(out.Speed),
		critChance = woex_num(out.CritChance),
		critMultiplier = woex_num(out.CritMultiplier),
		hitChance = woex_num(out.HitChance),
		accuracyHitChance = woex_num(out.AccuracyHitChance),
		isAttack = isAttack,
		manaCost = woex_num(out.ManaCost),
		minionDps = minionDps,
		life = woex_num(out.Life),
		energyShield = woex_num(out.EnergyShield),
		mana = woex_num(out.Mana),
		spirit = woex_num(out.Spirit),
		spiritUnreserved = woex_num(out.SpiritUnreserved ~= nil and out.SpiritUnreserved or out.Spirit),
		armour = woex_num(out.Armour),
		evasion = woex_num(out.Evasion),
		blockChance = woex_num(out.EffectiveBlockChance ~= nil and out.EffectiveBlockChance or out.BlockChance),
		ehp = woex_num(out.TotalEHP),
		physMaxHit = woex_num(out.PhysicalMaximumHitTaken),
		fireMaxHit = woex_num(out.FireMaximumHitTaken),
		coldMaxHit = woex_num(out.ColdMaximumHitTaken),
		lightningMaxHit = woex_num(out.LightningMaximumHitTaken),
		chaosMaxHit = woex_num(out.ChaosMaximumHitTaken),
		fireRes = woex_num(out.FireResist),
		fireResOverCap = woex_num(out.FireResistOverCap),
		fireResMax = fireCap,
		missingFireRes = missingFire,
		coldRes = woex_num(out.ColdResist),
		coldResOverCap = woex_num(out.ColdResistOverCap),
		coldResMax = coldCap,
		missingColdRes = missingCold,
		lightningRes = woex_num(out.LightningResist),
		lightningResOverCap = woex_num(out.LightningResistOverCap),
		lightningResMax = lightCap,
		missingLightningRes = missingLight,
		chaosRes = woex_num(out.ChaosResist),
		chaosResOverCap = woex_num(out.ChaosResistOverCap),
		chaosResMax = chaosCap,
		strength = woex_num(out.Str),
		dexterity = woex_num(out.Dex),
		intelligence = woex_num(out.Int),
		movementSpeedMod = woex_num(out.EffectiveMovementSpeedMod),
		tips = {},
	}
end

function __woex_ping()
	return dkjson.encode({
		ok = true,
		runtimeVersion = tostring((launch and launch.versionNumber) or "?"),
	})
end

local function set_options(b, req)
	local changed = false
	if req.weaponSet and b.itemsTab and b.itemsTab.activeItemSet then
		local maxSets = b.itemsTab.GetWeaponSetCount and b.itemsTab:GetWeaponSetCount() or 2
		local targetSet = math.max(1, math.min(maxSets, tonumber(req.weaponSet) or 1))
		if b.itemsTab.activeItemSet.weaponSet ~= targetSet then
			b.itemsTab.activeItemSet.weaponSet = targetSet
			b.buildFlag = true
			changed = true
		end
	end
	if req.skillGroup and b.skillsTab and b.skillsTab.socketGroupList then
		local idx = tonumber(req.skillGroup)
		if idx and idx >= 1 and idx <= #b.skillsTab.socketGroupList then
			if b.mainSocketGroup ~= idx then
				b.mainSocketGroup = idx
				b.buildFlag = true
				changed = true
			end
		end
	end
	if req.bossMode and req.bossMode ~= "" and b.configTab and b.configTab.input then
		local bossVal = tostring(req.bossMode)
		if b.configTab.input.enemyIsBoss ~= bossVal then
			b.configTab.input.enemyIsBoss = bossVal
			if b.configTab.BuildModList then
				b.configTab:BuildModList()
			end
			b.buildFlag = true
			changed = true
		end
	end
	return changed
end

local function refresh_build(b, changed)
	if changed or b.buildFlag then
		b.buildFlag = true
		for _ = 1, 3 do
			runCallback("OnFrame")
			if not b.buildFlag then
				break
			end
		end
		if launch and launch.promptMsg then
			error(StripEscapes(launch.promptMsg))
		end
	end
end

local equipment

local function capture_build(b, tree)
	return {
		level = b.characterLevel,
		group = b.mainSocketGroup,
		set = b.itemsTab.activeItemSet.weaponSet,
		config = b.configTab:CreateUndoState(),
		spec = tree and b.spec:CreateUndoState(),
		full = _G.__woex_advisor.snapshot_full_dps_flags(b),
		calculator = b.calcsTab.miscCalculator,
		env = b.calcsTab.mainEnv,
		output = b.calcsTab.mainOutput,
	}
end

local function restore_build(b, state)
	b.characterLevel = state.level
	b.mainSocketGroup = state.group
	b.itemsTab.activeItemSet.weaponSet = state.set
	b.calcsTab.miscCalculator = state.calculator
	b.calcsTab.mainEnv = copyTable(state.env, true)
	b.calcsTab.mainEnv.itemWarnings = copyTable(state.env.itemWarnings)
	b.calcsTab.mainOutput = state.output
	if state.spec then
		local spec = copyTable(state.spec, true)
		spec.hashOverrides = copyTable(state.spec.hashOverrides, true)
		b.spec:RestoreUndoState(spec)
		b.itemsTab:UpdateSockets()
	end
	_G.__woex_advisor.restore_full_dps_flags(b, state.full)
	b.configTab:RestoreUndoState(copyTable(state.config))
end

local function load_build(req)
	local plainSummary
	if launch then
		launch.promptMsg = nil
	end
	if _G.__woex_advisor and _G.__woex_advisor.begin_load then
		_G.__woex_advisor.begin_load()
	end
	local ok, err = pcall(function()
		launch.main:SetMode("BUILD", false, "WayOfExile", req.xml, true)
		runCallback("OnFrame")
		if launch and launch.promptMsg then
			error(StripEscapes(launch.promptMsg))
		end
		local b = launch.main.modes["BUILD"]
		if not b then
			error("BUILD mode did not initialize")
		end
		b.abortSave = false
		if not b.targetVersion then
			error("PoB2 build requires version conversion")
		end
		if not b.calcsTab or not b.calcsTab.miscCalculator then
			error("PoB2 " .. tostring(launch.versionNumber) .. " could not initialize this build. Check the tree version or update PoB2.", 0)
		end
		equipment = nil
		local changed = false
		if req.equipment then
			local delta = req.passiveDelta or {}
			local tree = #(delta.added or {}) > 0 or #(delta.removed or {}) > 0
			local opts = req.equipment.options
			local custom = opts.weaponSet or opts.skillGroup or opts.bossMode ~= ""
			local original = custom and capture_build(b, false)
			if custom then refresh_build(b, set_options(b, opts)) end
			equipment = capture_build(b, tree)
			if req.equipment.needsSummary then plainSummary = woex_build_summary(b, req.source) end
			if original then restore_build(b, original) end
		elseif req.adviceMode then
			plainSummary = woex_build_summary(b, req.source)
		end
		if type(req.level) == "number" and req.level >= 1 and req.level <= 100 then
			b.characterLevelAutoMode = false
			b.characterLevel = req.level
			b.controls.characterLevel:SetText(req.level)
			b.configTab:BuildModList()
			changed = true
		end
		refresh_build(b, set_options(b, req) or changed)
		changed = false
		if _G.__woex_advisor and _G.__woex_advisor.apply_load_options then
			if _G.__woex_advisor.apply_load_options(b, req) then
				b.buildFlag = true
				changed = true
			end
		end
		refresh_build(b, changed)
	end)
	if not ok then
		if _G.__woex_advisor and _G.__woex_advisor.reset_cache then
			_G.__woex_advisor.reset_cache()
		end
		return nil, tostring(err)
	end
	if _G.__woex_advisor and _G.__woex_advisor.mark_loaded then
		_G.__woex_advisor.mark_loaded(req.buildToken)
	end
	local b = launch.main.modes["BUILD"]
	local meta = _G.__woex_advisor and _G.__woex_advisor.get_meta and _G.__woex_advisor.get_meta(b) or nil
	if meta then
		local out = b.calcsTab.mainOutput
		meta.plainSummary = plainSummary
		meta.allocatedNodes = setmetatable({}, { __jsontype = "object" })
		for id, node in pairs(b.spec.allocNodes) do
			meta.allocatedNodes[tostring(id)] = node.allocMode or 0
		end
		meta.warnings = {}
		for _, line in ipairs(b.controls.warnings.lines) do
			table.insert(meta.warnings, StripEscapes(line))
		end
		meta.requirements = { Str = out.ReqStr or 0, Dex = out.ReqDex or 0, Int = out.ReqInt or 0 }
		for key, val in pairs(out) do
			if key:find("RequirementsOn", 1, true) then meta.requirements[key] = val end
		end
		for _, req in ipairs(b.calcsTab.mainEnv.requirementsTable) do
			if req.source == "Support Gems" then
				for _, attr in ipairs({ "Str", "Dex", "Int" }) do
					meta.requirements[attr .. "Supports"] = req[attr] or 0
				end
			end
		end
		meta.manaUnreserved = woex_num(out.ManaUnreserved)
		meta.lifeUnreserved = woex_num(out.LifeUnreserved)
	end
	return dkjson.encode({
		ok = true,
		runtimeVersion = tostring((launch and launch.versionNumber) or "?"),
		calc = woex_build_summary(b, req.source, req.equipment),
		adviceMeta = meta,
	})
end

local lastGoodLoad

function __woex_load_build(reqJson)
	local function refuse(reason)
		return dkjson.encode({ ok = false, error = tostring(reason) })
	end
	local req, _, err = dkjson.decode(reqJson)
	if not req or err then return refuse(err or "Invalid load request") end
	if type(req.xml) ~= "string" or req.xml == "" then return refuse("Missing PoB2 XML payload") end
	local parsed, doc, parseErr = pcall(common.xml.ParseXML, req.xml)
	if not parsed or parseErr or not doc or not doc[1] or doc[1].elem ~= "PathOfBuilding2" then
		return refuse(parseErr or "Expected a PathOfBuilding2 XML document")
	end
	for _, tree in ipairs(doc[1]) do
		if type(tree) == "table" and tree.elem == "Tree" then
			for _, spec in ipairs(tree) do
				local version = type(spec) == "table" and spec.elem == "Spec" and spec.attrib.treeVersion
				if version and not treeVersions[version] then
					return refuse("PoB2 " .. tostring(launch.versionNumber) .. " does not know tree version " .. version .. ". Update PoB2.")
				end
			end
		end
	end
	local ok, reply, reason = pcall(load_build, req)
	if ok and reply then
		lastGoodLoad = req
		return reply
	end
	if lastGoodLoad then
		local restored, result = pcall(load_build, lastGoodLoad)
		if not restored or not result then
			lastGoodLoad = nil
			return refuse("Load failed and PoB2 could not restore the previous build")
		end
	end
	return refuse(reason or reply)
end

local function woex_slot_is_shown(slot)
	if slot.shown == nil then
		return true
	end
	if type(slot.shown) == "function" then
		local ok, shown = pcall(slot.shown)
		return ok and shown and true or false
	end
	return slot.shown and true or false
end

local function woex_is_valid_active_slot(b, item, slotName, activeWeaponSet)
	if not slotName or slotName == "" then
		return false
	end
	local slot = b.itemsTab.slots and b.itemsTab.slots[slotName]
	if not slot or slot.inactive then
		return false
	end
	if slot.weaponSet and slot.weaponSet ~= activeWeaponSet then
		return false
	end
	if not slot.weaponSet and not woex_slot_is_shown(slot) then
		return false
	end
	if not b.itemsTab.IsItemValidForSlot then
		return false
	end
	local ok, valid = pcall(function() return b.itemsTab:IsItemValidForSlot(item, slotName) end)
	return ok and valid and true or false
end

local function woex_candidate_slots(b, item)
	if b.itemsTab.UpdateSockets then
		pcall(function() b.itemsTab:UpdateSockets() end)
	end
	local activeWeaponSet = woex_effective_weapon_set(b)
	local slots = {}
	local seen = {}
	local function add_if_valid(name)
		if name and name ~= "" and not seen[name] and woex_is_valid_active_slot(b, item, name, activeWeaponSet) then
			seen[name] = true
			table.insert(slots, name)
		end
	end
	local ordered = b.itemsTab.orderedSlots or {}
	if item.type == "Jewel" then
		local limitKey
		local ignoreLimits = b.configTab and b.configTab.input and b.configTab.input.ignoreJewelLimits
		local atLimit = false
		if item.limit and item.limit > 0 and not ignoreLimits then
			limitKey = (item.base and item.base.subType == "Timeless") and "Historic" or item.title
			local count = 0
			for _, slot in ipairs(ordered) do
				local slotName = slot.slotName
				if slotName and slotName:match("^Jewel") and slot.selItemId and slot.selItemId ~= 0 then
					local cur = b.itemsTab.items and b.itemsTab.items[slot.selItemId]
					if cur and cur.type == "Jewel" then
						local curKey = (cur.base and cur.base.subType == "Timeless") and "Historic" or cur.title
						if curKey == limitKey then
							count = count + 1
						end
					end
				end
			end
			atLimit = count >= item.limit
		end
		for _, slot in ipairs(ordered) do
			local slotName = slot.slotName
			if slotName and slotName:match("^Jewel") then
				if atLimit then
					local cur = slot.selItemId and slot.selItemId ~= 0 and b.itemsTab.items and b.itemsTab.items[slot.selItemId]
					local curKey = cur and cur.type == "Jewel" and ((cur.base and cur.base.subType == "Timeless") and "Historic" or cur.title) or nil
					if curKey == limitKey then
						add_if_valid(slotName)
					end
				else
					add_if_valid(slotName)
				end
			end
		end
		return slots
	end
	if b.itemsTab.GetComparisonSlotNameForItem then
		local ok, preferred = pcall(function() return b.itemsTab:GetComparisonSlotNameForItem(item) end)
		if ok and preferred then
			add_if_valid(preferred)
		end
	end
	for _, slot in ipairs(ordered) do
		if slot.slotName then
			add_if_valid(slot.slotName)
		end
	end
	return slots
end

function __woex_compare_item(reqJson)
	local req, _, decErr = dkjson.decode(reqJson)
	if not req or decErr then
		return dkjson.encode({ ok = false, error = "invalid compare request JSON: " .. tostring(decErr) })
	end
	local b = launch and launch.main and launch.main.modes and launch.main.modes["BUILD"]
	if not b or not b.calcsTab or not b.itemsTab then
		return dkjson.encode({ ok = false, error = "no PoB2 build is loaded" })
	end
	if type(req.rawText) ~= "string" or req.rawText == "" then
		return dkjson.encode({ ok = false, error = "missing item text" })
	end
	local active
	local ok, result = pcall(function()
		if equipment then
			if equipment.spec then _G.__woex_advisor.preserve_passive_routes(b) end
			active = capture_build(b, equipment.spec)
			restore_build(b, equipment)
		end
		local item = new("Item"):Item(req.rawText)
		if item.BuildAndParseRaw then
			item:BuildAndParseRaw()
		end
		if not item.base then
			error("item text is not a recognized Path of Exile 2 item")
		end
		local calcFunc, baseOut = b.calcsTab:GetMiscCalculator()
		if not calcFunc or not baseOut then
			error("PoB2 calculator is unavailable for the loaded build")
		end
		local slots = woex_candidate_slots(b, item)
		if #slots == 0 then
			error("no compatible equipment slot found for item type " .. tostring(item.type or "unknown"))
		end
		local focusNames = equipment and {} or _G.__woex_advisor.focus_names()
		local useFull = #focusNames > 0 or woex_num(baseOut.FullDPS) > 0
		local dpsMetricLabel = useFull and "Full DPS" or "Combined DPS"
		local function metricDps(out)
			if useFull then
				return woex_num(out.FullDPS)
			end
			return woex_combined_dps(out)
		end
		local baseDps = metricDps(baseOut)
		local baseEhp = woex_num(baseOut.TotalEHP)
		local bestSlot
		local bestOut
		local bestScore = -math.huge
		for _, slotName in ipairs(slots) do
			local candidateOut = calcFunc({ repSlotName = slotName, repItem = item }, useFull)
			if candidateOut then
				local dpsPct = baseDps > 0 and ((metricDps(candidateOut) - baseDps) / baseDps) or 0
				local ehpPct = baseEhp > 0 and ((woex_num(candidateOut.TotalEHP) - baseEhp) / baseEhp) or 0
				local score = dpsPct + ehpPct
				if score > bestScore then
					bestScore = score
					bestSlot = slotName
					bestOut = candidateOut
				end
			end
		end
		if not bestOut then
			error("PoB2 returned no output when comparing item")
		end
		local newDps = metricDps(bestOut)
		local dpsDelta = newDps - baseDps
		local dpsPct = baseDps > 0 and (dpsDelta / baseDps * 100) or 0
		local newEhp = woex_num(bestOut.TotalEHP)
		local ehpDelta = newEhp - baseEhp
		local ehpPct = baseEhp > 0 and (ehpDelta / baseEhp * 100) or 0
		local fireCap, missingFire = woex_resist_cap(bestOut, "Fire")
		local coldCap, missingCold = woex_resist_cap(bestOut, "Cold")
		local lightCap, missingLight = woex_resist_cap(bestOut, "Lightning")
		return {
			slot = tostring(bestSlot),
			focusNames = focusNames,
			dpsMetricLabel = dpsMetricLabel,
			dpsDelta = dpsDelta,
			dpsDeltaPct = dpsPct,
			ehpDelta = ehpDelta,
			ehpDeltaPct = ehpPct,
			lifeDelta = woex_num(bestOut.Life) - woex_num(baseOut.Life),
			esDelta = woex_num(bestOut.EnergyShield) - woex_num(baseOut.EnergyShield),
			armourDelta = woex_num(bestOut.Armour) - woex_num(baseOut.Armour),
			evasionDelta = woex_num(bestOut.Evasion) - woex_num(baseOut.Evasion),
			spiritDelta = woex_num(bestOut.Spirit) - woex_num(baseOut.Spirit),
			fireResDelta = woex_num(bestOut.FireResist) - woex_num(baseOut.FireResist),
			coldResDelta = woex_num(bestOut.ColdResist) - woex_num(baseOut.ColdResist),
			lightningResDelta = woex_num(bestOut.LightningResist) - woex_num(baseOut.LightningResist),
			chaosResDelta = woex_num(bestOut.ChaosResist) - woex_num(baseOut.ChaosResist),
			fireResAfter = woex_num(bestOut.FireResist),
			coldResAfter = woex_num(bestOut.ColdResist),
			lightningResAfter = woex_num(bestOut.LightningResist),
			chaosResAfter = woex_num(bestOut.ChaosResist),
			fireResMaxBefore = woex_resist_cap(baseOut, "Fire"),
			coldResMaxBefore = woex_resist_cap(baseOut, "Cold"),
			lightningResMaxBefore = woex_resist_cap(baseOut, "Lightning"),
			fireResMax = fireCap,
			coldResMax = coldCap,
			lightningResMax = lightCap,
			missingFireRes = missingFire,
			missingColdRes = missingCold,
			missingLightningRes = missingLight,
			strDelta = woex_num(bestOut.Str) - woex_num(baseOut.Str),
			dexDelta = woex_num(bestOut.Dex) - woex_num(baseOut.Dex),
			intDelta = woex_num(bestOut.Int) - woex_num(baseOut.Int),
		}
	end)
	if active then restore_build(b, active) end
	if not ok then
		return dkjson.encode({ ok = false, error = tostring(result) })
	end
	return dkjson.encode({ ok = true, delta = result })
end

_G.__woex_on_frame = function()
	runCallback("OnFrame")
end

_G.__woex_helpers = {
	num = woex_num,
	combined_dps = woex_combined_dps,
	effective_weapon_set = woex_effective_weapon_set,
	skill_label = woex_skill_label,
	slot_is_shown = woex_slot_is_shown,
}
