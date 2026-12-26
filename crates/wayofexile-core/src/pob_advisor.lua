local dkjson = require("dkjson")

local BATCH_MS, INTERACTIVE_MS = 1000, 180
local MAX_PASSIVE_DIST = 8
local SWAP_TOP_ADDS_PER_METRIC = 15
local SWAP_TOP_REFUNDS_PER_METRIC = 20

local H = _G.__woex_helpers
local woex_num = H.num
local woex_combined_dps = H.combined_dps
local woex_effective_weapon_set = H.effective_weapon_set
local woex_skill_label = H.skill_label
local woex_slot_is_shown = H.slot_is_shown

local advisor_state = {
	loadedOk = false,
	buildToken = "",
	slow = false,
	cache = {},
	calcFunc = nil,
	baseOut = nil,
	useFull = false,
	dpsUnavailable = false,
	canSinglePass = false,
	hasAllocatedNotableMod = false,
	mainSkillKey = nil,
	focusSkills = {},
	rejectedFocusSkills = {},
	focusReady = false,
	unknownAttributeNodes = {},
	treeVersion = "",
	baseEnv = nil,
	baseLegality = nil,
	maxLineageCount = 1,
	droppedLegality = 0,
	sectionNote = nil,
	configOptions = nil,
	emotionMap = nil,
}

local function reset_cache()
	advisor_state.loadedOk = false
	advisor_state.buildToken = ""
	advisor_state.slow = false
	advisor_state.cache = { assumptions = {}, flipped = {} }
	advisor_state.calcFunc = nil
	advisor_state.calcCache = nil
	advisor_state.baseOut = nil
	advisor_state.baseEnv = nil
	advisor_state.baseLegality = nil
	advisor_state.otherSets = {}
	advisor_state.baselineProblems = {}
	advisor_state.maxLineageCount = 1
	advisor_state.droppedLegality = 0
	advisor_state.sectionNote = nil
	advisor_state.useFull = false
	advisor_state.dpsUnavailable = false
	advisor_state.canSinglePass = false
	advisor_state.hasAllocatedNotableMod = false
	advisor_state.mainSkillKey = nil
	advisor_state.focusSkills = {}
	advisor_state.focusNames = {}
	advisor_state.rejectedFocusSkills = {}
	advisor_state.focusReady = false
	advisor_state.unknownAttributeNodes = {}
	advisor_state.treeVersion = ""
end

local function begin_load()
	reset_cache()
	collectgarbage("setpause", 151)
	collectgarbage("setstepmul", 200)
end

local function mark_loaded(token)
	advisor_state.buildToken = token
	advisor_state.loadedOk = true
end

local function load_config_options()
	if advisor_state.configOptions ~= nil then
		return advisor_state.configOptions
	end
	local ok, opts = pcall(LoadModule, "Modules/ConfigOptions")
	if ok and type(opts) == "table" then
		advisor_state.configOptions = opts
	else
		advisor_state.configOptions = {}
	end
	return advisor_state.configOptions
end

local function get_emotion_map()
	if advisor_state.emotionMap then
		return advisor_state.emotionMap
	end
	local map = {}
	if data and data.emotions then
		for metaId, entry in pairs(data.emotions) do
			if type(entry) == "table" and not entry.radiusJewel and type(entry.name) == "string" then
				local token = entry.name:match("(%S+)$")
				if token then
					map[token] = metaId
				end
			end
		end
	end
	advisor_state.emotionMap = map
	return map
end

local function metric_dps(out, useFull)
	if not out then
		return 0
	end
	if useFull then
		return woex_num(out.FullDPS)
	end
	return woex_combined_dps(out)
end

local function woex_raw_hit(val)
	local n = tonumber(val)
	if not n or n ~= n then
		return 0
	end
	if n == math.huge then
		return math.huge
	end
	if n == -math.huge then
		return 0
	end
	return n
end

local function raw_max_hits(out)
	return {
		physical = woex_raw_hit(out and out.PhysicalMaximumHitTaken),
		fire = woex_raw_hit(out and out.FireMaximumHitTaken),
		cold = woex_raw_hit(out and out.ColdMaximumHitTaken),
		lightning = woex_raw_hit(out and out.LightningMaximumHitTaken),
		chaos = woex_raw_hit(out and out.ChaosMaximumHitTaken),
	}
end

local function max_hits_from_out(out)
	local raw = raw_max_hits(out)
	return {
		physical = raw.physical == math.huge and 0 or raw.physical,
		fire = raw.fire == math.huge and 0 or raw.fire,
		cold = raw.cold == math.huge and 0 or raw.cold,
		lightning = raw.lightning == math.huge and 0 or raw.lightning,
		chaos = raw.chaos == math.huge and 0 or raw.chaos,
	}
end

local function immune_list(rawHits)
	local list = {}
	for _, key in ipairs({ "chaos", "cold", "fire", "lightning", "physical" }) do
		if rawHits[key] == math.huge then
			table.insert(list, key)
		end
	end
	return list
end

local function weakest_type(rawHits)
	local bestKey
	local bestVal = math.huge
	for _, key in ipairs({ "physical", "fire", "cold", "lightning", "chaos" }) do
		local val = rawHits[key]
		if val ~= math.huge and val < bestVal then
			bestVal = val
			bestKey = key
		end
	end
	return bestKey or "physical"
end

local function pct_delta(newVal, baseVal)
	if baseVal > 0 then
		return (newVal - baseVal) / baseVal * 100
	end
	return 0
end

local function make_baseline(baseOut, useFull, dpsUnavailable)
	local rawHits = raw_max_hits(baseOut)
	local hits = max_hits_from_out(baseOut)
	local immune = immune_list(rawHits)
	local weakest = weakest_type(rawHits)
	local dps = metric_dps(baseOut, useFull)
	local label = useFull and (dpsUnavailable and "Full DPS (unavailable)" or "Full DPS") or "Combined DPS"
	return {
		dps = dps,
		dpsMetricLabel = label,
		dpsUnavailable = dpsUnavailable and true or false,
		ehp = woex_num(baseOut and baseOut.TotalEHP),
		maxHits = hits,
		rawMaxHits = rawHits,
		immune = immune,
		weakest = weakest,
	}
end

local function compute_deltas(out, baseOut, baseRawHits, weakest, useFull)
	local baseDps = metric_dps(baseOut, useFull)
	local baseEhp = woex_num(baseOut and baseOut.TotalEHP)
	local rawHits = raw_max_hits(out)
	local maxHitPct = {}
	local immLost = {}
	local immGained = {}
	for _, key in ipairs({ "physical", "fire", "cold", "lightning", "chaos" }) do
		local bVal = baseRawHits[key]
		local nVal = rawHits[key]
		if bVal == math.huge and nVal ~= math.huge then
			maxHitPct[key] = -100
			table.insert(immLost, key)
		elseif bVal ~= math.huge and nVal == math.huge then
			maxHitPct[key] = 0
			table.insert(immGained, key)
		elseif bVal == math.huge and nVal == math.huge then
			maxHitPct[key] = 0
		else
			maxHitPct[key] = pct_delta(nVal, bVal)
		end
	end
	local dpsPct = pct_delta(metric_dps(out, useFull), baseDps)
	local ehpPct = pct_delta(woex_num(out and out.TotalEHP), baseEhp)
	local before, after = baseRawHits[weakest_type(baseRawHits)], rawHits[weakest_type(rawHits)]
	local weakestPct = before ~= math.huge and after ~= math.huge and pct_delta(after, before) or 0
	local losses = setmetatable({}, { __jsontype = "object" })
	for _, stat in ipairs({ "Str", "Dex", "Int", "FireResist", "ColdResist", "LightningResist", "ChaosResist" }) do
		if out[stat] and baseOut[stat] and out[stat] < baseOut[stat] then
			losses[stat] = out[stat] - baseOut[stat]
		end
	end
	return dpsPct, ehpPct, maxHitPct, weakestPct, immLost, immGained, losses
end

local function is_row_measured(dpsPct, ehpPct, maxHitPct, immLost, immGained)
	if math.abs(dpsPct) > 1e-6 or math.abs(ehpPct) > 1e-6 then
		return true
	end
	if (immLost and #immLost > 0) or (immGained and #immGained > 0) then
		return true
	end
	for _, key in ipairs({ "physical", "fire", "cold", "lightning", "chaos" }) do
		if math.abs(maxHitPct[key] or 0) > 1e-6 then
			return true
		end
	end
	return false
end

local function push_unique(list, seen, text)
	if text and text ~= "" and not seen[text] then
		seen[text] = true
		table.insert(list, text)
	end
end

local function config_option_map()
	if advisor_state.configOptionMap then
		return advisor_state.configOptionMap
	end
	local map = {}
	for _, opt in ipairs(load_config_options()) do
		if type(opt) == "table" and type(opt.var) == "string" and not map[opt.var] then
			map[opt.var] = opt
			for _, field in ipairs({ "ifCond", "ifMult", "ifFlag", "ifEnemyCond" }) do
				local key = opt[field]
				if type(key) == "string" then map[key] = map[key] or opt end
			end
		end
	end
	advisor_state.configOptionMap = map
	return map
end

local function clean_opt_label(opt, fallback)
	local label = StripEscapes(tostring((opt and opt.label) or fallback or ""))
	label = label:gsub(":%s*$", ""):match("^%s*(.-)%s*$") or label
	return label
end

local function assume_option(b, opt, assumes, seen)
	if not opt or advisor_state.explicitConditions[opt.var] then return end
	local id = opt.var
	if id == "enemyDistance" and advisor_state.melee then return end
	local value = b.configTab.input[id]
	if value == nil then value = (b.configTab.placeholder or {})[id] end
	if value == nil then value = opt.defaultPlaceholderState end
	if value == nil then value = opt.defaultState end
	if value == nil and opt.type == "check" then value = false end
	if value == nil then return end
	local label = clean_opt_label(opt, id):gsub("%?$", "")
	local text = tostring(value)
	if id == "enemyDistance" then text = tostring(value / 10) .. "m" end
	if type(value) == "boolean" then text = value and "yes" or "no" end
	local note = "Assumes " .. label .. " = " .. text
	advisor_state.cache.assumptions[note] = {
		id = id, label = clean_opt_label(opt, id), value = value,
		kind = type(value) == "boolean" and "bool" or type(value), text = note,
	}
	push_unique(assumes, seen, note)
end

local function scan_mods(b, mods, assumes, seen)
	local options = config_option_map()
	for _, mod in ipairs(mods or {}) do
		if type(mod) == "table" then
			for _, tag in ipairs(mod) do
				if type(tag) == "table" then
					if tag.type == "DistanceRamp" or tag.type == "MultiplierThreshold" and tag.var == "EnemyDistance" then
						assume_option(b, options.enemyDistance, assumes, seen)
					end
					assume_option(b, options[tag.var], assumes, seen)
					for _, var in ipairs(tag.varList or {}) do assume_option(b, options[var], assumes, seen) end
				end
			end
		end
	end
end

local function unset_config_assumptions_for_nodes(b, nodes, assumes, seen)
	for _, node in ipairs(nodes) do scan_mods(b, node.modList, assumes, seen) end
end

local function gem_assumptions(b, gem, assumes, seen)
	local effect = gem and gem.grantedEffect
	if not effect then return end
	for _, stats in pairs(effect.statSets or {}) do
		for _, mods in pairs(stats.statMap or {}) do scan_mods(b, mods, assumes, seen) end
	end
	for _, opt in ipairs(load_config_options()) do
		local skill = opt.ifSkill
		if opt.var and (skill == gem.name or type(skill) == "table" and isValueInArray(skill, gem.name)) then
			assume_option(b, opt, assumes, seen)
		end
	end
end

local function check_ehp_discontinuity(out, baseOut, ehpPct, maxHitPct, assumes, seen)
	if ehpPct > 0 and (woex_num(out.sharedMindOverMatter) > woex_num(baseOut.sharedMindOverMatter)
		or (out.AnySpecificMindOverMatter and not baseOut.AnySpecificMindOverMatter)) then
		push_unique(assumes, seen, "Assumes full mana when hit")
		return true
	end
	local baseWard = woex_num(baseOut and baseOut.Ward)
	local newWard = woex_num(out and out.Ward)
	if baseWard <= 0 and newWard > 0 then
		push_unique(assumes, seen, "Adds Runic Ward from 0; PoB2 Total EHP jumps sharply")
		return true
	end
	if ehpPct > 50 then
		local sum = 0
		for _, key in ipairs({ "physical", "fire", "cold", "lightning", "chaos" }) do
			sum = sum + math.abs(maxHitPct[key] or 0)
		end
		local avgMh = sum / 5
		if ehpPct > 5 * math.max(5, avgMh) then
			push_unique(assumes, seen, "Total EHP jumps sharply compared to max hit")
			return true
		end
	end
	return false
end

local function filter_bonded_lines(b, item, lines)
	if type(lines) ~= "table" or #lines == 0 then
		return {}
	end
	local canBonded = advisor_state.cache.canBonded
	if canBonded == nil and advisor_state.baseEnv then
		canBonded = false
		local calcsMod = b.calcsTab and b.calcsTab.calcs
		if advisor_state.baseEnv.allocNodes and calcsMod and type(calcsMod.buildModListForNodeList) == "function" then
			local ok, ml = pcall(calcsMod.buildModListForNodeList, advisor_state.baseEnv, advisor_state.baseEnv.allocNodes, true, true)
			if ok and ml and ml:Flag(nil, "CanUseBonded") then
				canBonded = true
			end
		end
		if not canBonded and advisor_state.baseEnv.modDB and advisor_state.baseEnv.modDB:Flag(nil, "CanUseBonded") then
			canBonded = true
		end
	end
	advisor_state.cache.canBonded = canBonded
	if not canBonded and item and item.socketedIdolsUseBondedModifiers then
		canBonded = true
	end
	if canBonded then
		return lines
	end
	local filtered = {}
	for _, line in ipairs(lines) do
		if not tostring(line):match("^Bonded:") then
			table.insert(filtered, line)
		end
	end
	return filtered
end

local function find_existing_anoint(item)
	if not item then
		return nil, nil, nil
	end
	for _, listName in ipairs({ "enchantModLines", "implicitModLines", "explicitModLines" }) do
		local lines = item[listName]
		if type(lines) == "table" then
			for i, line in ipairs(lines) do
				if type(line) == "table" and type(line.line) == "string" then
					local name = line.line:match("^Allocates (.+)$")
					if name then
						return listName, i, name
					end
				end
			end
		end
	end
	return nil, nil, nil
end

local function usage_condition_assumptions(gemData, group)
	local assumes = {}
	local seen = {}
	local eff = gemData and gemData.grantedEffect
	if not eff or type(eff.addSkillTypes) ~= "table" or not _G.SkillType then
		return assumes
	end
	local activeSkill = group and type(group.displaySkillList) == "table" and group.displaySkillList[1]
	local existing = (activeSkill and activeSkill.skillTypes) or {}
	local hasUsage = false
	local hasGlory = false
	for _, st in ipairs(eff.addSkillTypes) do
		if st == SkillType.HasUsageCondition and not existing[SkillType.HasUsageCondition] then
			hasUsage = true
		elseif st == SkillType.CanGainGlory and not existing[SkillType.CanGainGlory] then
			hasGlory = true
		end
	end
	if hasUsage then
		local desc = "Usage condition: skill can only be used when its condition is met"
		if eff.statSets then
			for _, ss in pairs(eff.statSets) do
				if type(ss.constantStats) == "table" then
					for _, cs in ipairs(ss.constantStats) do
						local k = tostring(cs[1] or "")
						if k:match("moved_X_distance") then
							desc = "Usage condition: requires moving before using"
						elseif k:match("combo") then
							desc = "Usage condition: requires combo stacks to use"
						end
					end
				end
			end
		end
		push_unique(assumes, seen, desc)
	end
	if hasGlory then
		push_unique(assumes, seen, "Requires Glory to use")
	end
	return assumes
end

local function format_compact_dps(val)
	local a = math.abs(val)
	if a >= 1000000 then
		return string.format("%.2fM", a / 1000000)
	elseif a >= 10000 then
		return string.format("%.1fK", a / 1000)
	elseif a >= 1000 then
		return string.format("%.2fK", a / 1000)
	else
		return string.format("%.0f", a)
	end
end

local function diff_support_skill_dps(b, group, gem, baseOut, out, env, baseDps)
	if type(out.SkillDPS) ~= "table" then
		return pct_delta(woex_num(out.FullDPS), baseDps), {}
	end
	local baseByKey = {}
	if type(baseOut and baseOut.SkillDPS) == "table" then
		for _, s in ipairs(baseOut.SkillDPS) do
			local k = tostring(s.name or "") .. "|" .. tostring(s.skillPart or "") .. "|" .. tostring(s.trigger or "")
			baseByKey[k] = (baseByKey[k] or 0) + woex_num(s.dps) * (tonumber(s.count) or 1)
		end
	end
	local supportGrantedNames = {}
	if env and env.player and type(env.player.activeSkillList) == "table" and _G.SkillType then
		for _, sk in ipairs(env.player.activeSkillList) do
			local st = sk.skillTypes
			local isTrig = st and (st[SkillType.Triggered] or st[SkillType.SkillGrantedBySupport])
			if isTrig and sk.socketGroup == group and sk.activeEffect and sk.activeEffect.grantedEffect then
				local n = b.calcsTab.calcs.getActiveSkillDisplayName(sk)
				if n ~= "" then
					supportGrantedNames[n] = true
				end
			end
		end
	end
	for _, effect in ipairs(gem.additionalGrantedEffects or {}) do
		local types = effect.skillTypes or {}
		if types[SkillType.SkillGrantedBySupport] or types[SkillType.Triggered] then supportGrantedNames[effect.name] = true end
	end
	local triggeredAdded = 0
	local assumes = {}
	local seen = {}
	for _, s in ipairs(out.SkillDPS) do
		local name = tostring(s.name or "")
		local k = name .. "|" .. tostring(s.skillPart or "") .. "|" .. tostring(s.trigger or "")
		local dps = woex_num(s.dps) * (tonumber(s.count) or 1)
		local oldDps = baseByKey[k] or 0
		local isNew = (oldDps == 0 and dps > 0)
		local source = s.source or name
		local isSupportTrig = supportGrantedNames[source] or supportGrantedNames[source:gsub(" %b()$", "")]
		if (isSupportTrig or isNew and s.trigger and s.trigger ~= "") and dps > oldDps then
			triggeredAdded = triggeredAdded + dps - oldDps
			push_unique(assumes, seen, "Triggered skill: " .. source .. " (+" .. format_compact_dps(dps - oldDps) .. " DPS)")
		end
	end
	if #assumes == 0 then
		for _, effect in ipairs(gem.additionalGrantedEffects or {}) do
			if supportGrantedNames[effect.name] then
				push_unique(assumes, seen, "Triggered skill: " .. effect.name)
			end
		end
	end
	local ownFull = math.max(0, woex_num(out.FullDPS) - triggeredAdded)
	return pct_delta(ownFull, baseDps), assumes
end

local function approx_eq(a, bVal)
	local diff = math.abs((a or 0) - (bVal or 0))
	local scale = math.max(1, math.abs(a or 0), math.abs(bVal or 0))
	return diff <= scale * 1e-5
end

local function same_calc_result(outA, outB, useFull)
	if not approx_eq(metric_dps(outA, useFull), metric_dps(outB, useFull)) then
		return false
	end
	if not approx_eq(woex_num(outA.TotalEHP), woex_num(outB.TotalEHP)) then
		return false
	end
	local hA = raw_max_hits(outA)
	local hB = raw_max_hits(outB)
	for _, key in ipairs({ "physical", "fire", "cold", "lightning", "chaos" }) do
		if (hA[key] == math.huge) ~= (hB[key] == math.huge) then
			return false
		end
		if hA[key] ~= math.huge and not approx_eq(hA[key], hB[key]) then
			return false
		end
	end
	return true
end

local function run_frames(b)
	b.buildFlag = true
	for _ = 1, 3 do
		if _G.__woex_on_frame then
			_G.__woex_on_frame()
		end
		if not b.buildFlag then
			break
		end
	end
	if launch and launch.promptMsg then
		error(StripEscapes(launch.promptMsg))
	end
end

local function group_has_active(group)
	if type(group.displaySkillList) == "table" and #group.displaySkillList > 0 then
		return true
	end
	if group.gemList then
		for _, gem in ipairs(group.gemList) do
			if gem.enabled ~= false and gem.gemData and gem.gemData.grantedEffect and not gem.gemData.grantedEffect.support then
				return true
			end
		end
	end
	return false
end

local function group_calc_weapon_set(b, group)
	local calcWsRaw
	if b.skillsTab and b.skillsTab.GetSocketGroupWeaponSet then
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
	if calcWsRaw and calcWsRaw >= 1 and calcWsRaw <= 3 then
		return calcWsRaw
	end
	return nil
end

local function snapshot_full_dps_flags(b)
	local list = b.skillsTab and b.skillsTab.socketGroupList or {}
	local saved = {}
	for idx, group in ipairs(list) do
		saved[idx] = group.includeInFullDPS
	end
	return saved
end

local function restore_full_dps_flags(b, saved)
	local list = b.skillsTab and b.skillsTab.socketGroupList or {}
	for idx, group in ipairs(list) do
		group.includeInFullDPS = saved[idx]
	end
end

local function with_focus_flags(b, focusList, fn)
	local list = b.skillsTab and b.skillsTab.socketGroupList or {}
	local wanted = {}
	for _, idx in ipairs(focusList or {}) do
		wanted[idx] = true
	end
	local saved = snapshot_full_dps_flags(b)
	for idx, group in ipairs(list) do
		group.includeInFullDPS = wanted[idx] and true or false
	end
	local ok, r1, r2, r3 = pcall(fn)
	restore_full_dps_flags(b, saved)
	if not ok then
		error(r1)
	end
	return r1, r2, r3
end

local function pick_default_focus(b)
	local list = b.skillsTab and b.skillsTab.socketGroupList or {}
	local flagged = {}
	for idx, group in ipairs(list) do
		if group.enabled ~= false and group.includeInFullDPS and group_has_active(group) then
			table.insert(flagged, idx)
		end
	end
	if #flagged > 0 then
		return flagged
	end
	local calcsMod = b.calcsTab and b.calcsTab.calcs
	local okMisc, calcFunc = pcall(function()
		return b.calcsTab and b.calcsTab.GetMiscCalculator and b.calcsTab:GetMiscCalculator()
	end)
	local weaponSet = woex_effective_weapon_set(b)
	local mainGroup = tonumber(b.mainSocketGroup) or 1
	local bestIdx
	local bestDps = -1
	local bestSockets = false
	for idx, group in ipairs(list) do
		if group.enabled ~= false and group_has_active(group) then
			local calcWs = group_calc_weapon_set(b, group)
			local dps = 0
			local gotFull = false
			if calcsMod and type(calcsMod.calcFullDPS) == "function" then
				local override = { mainSocketGroup = idx }
				if calcWs then
					override.weaponSet = calcWs
				end
				local okFull, fullRes = pcall(function()
					return with_focus_flags(b, { idx }, function()
						return calcsMod.calcFullDPS(b, "CALCULATOR", override)
					end)
				end)
				if okFull and type(fullRes) == "table" then
					dps = woex_num(fullRes.combinedDPS)
					gotFull = true
				end
			end
			if not gotFull then
				local sOut
				if idx == mainGroup and (not calcWs or calcWs == weaponSet) then
					sOut = (b.calcsTab and b.calcsTab.mainOutput) or {}
				elseif calcsMod and type(calcsMod.initEnv) == "function" and type(calcsMod.perform) == "function" then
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
					if okEnv and sEnv and sEnv.player and sEnv.player.output then
						sOut = sEnv.player.output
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
					end
				end
				dps = woex_combined_dps(sOut or {})
			end
			local sockets = false
			for _, gem in ipairs(group.gemList or {}) do
				if gem.enabled ~= false and gem.gemData and gem.gemData.grantedEffect.support then sockets = true end
			end
			if idx == mainGroup and dps > 0 and sockets then return { idx } end
			if dps > 0 and ((sockets and not bestSockets) or sockets == bestSockets and dps > bestDps) then
				bestSockets = sockets
				bestDps = dps
				bestIdx = idx
			end
		end
	end
	if bestIdx then
		if bestIdx ~= mainGroup then
			advisor_state.sectionNote = "The selected group has no measurable damage or support sockets. Using " .. woex_skill_label(list[bestIdx], bestIdx) .. "."
		end
		return { bestIdx }
	end
	if list[mainGroup] and group_has_active(list[mainGroup]) then return { mainGroup } end
	return {}
end

local function validate_focus_skills(b, requested)
	local list = b.skillsTab and b.skillsTab.socketGroupList or {}
	local valid = {}
	local rejected = {}
	local seen = {}
	for _, rawIdx in ipairs(requested) do
		local idx = tonumber(rawIdx)
		if not idx or idx ~= math.floor(idx) or idx < 1 or idx > #list then
			table.insert(rejected, rawIdx)
		elseif not seen[idx] then
			seen[idx] = true
			local group = list[idx]
			if group and group.enabled ~= false and group_has_active(group) then
				table.insert(valid, idx)
			else
				table.insert(rejected, idx)
			end
		end
	end
	table.sort(valid)
	table.sort(rejected, function(a, c)
		return (tonumber(a) or 0) < (tonumber(c) or 0)
	end)
	return valid, rejected
end

local function apply_load_options(b, req)
	reset_cache()
	advisor_state.slow = req.slow and true or false
	advisor_state.explicitConditions = {}
	for id in req.xml:gmatch('<Input%s+[^>]-name="([^"]+)"') do advisor_state.explicitConditions[id] = true end
	local changed = false
	local delta = { applied = {}, ignored = {} }
	advisor_state.passiveDelta = delta
	advisor_state.rejectedConditions = copyTable(req.rejectedConditions or {}, true)
	advisor_state.focusNames = {}
	advisor_state.adviceMode = req.adviceMode or #req.focusSkills > 0

	if type(req.passiveDelta) == "table" and b.spec and b.spec.nodes then
		local spec = b.spec
		local requested = {}
		local function update(ids, add)
			for _, id in ipairs(ids or {}) do
				local node = spec.nodes[id]
				if not node or (node.alloc == true) == add or node.type == "ClassStart" or node.type == "AscendClassStart" then
					table.insert(delta.ignored, id)
				else
					if add then
						local attr = (req.passiveDelta.attributes or {})[tostring(id)]
						if node.isAttribute and attr then
							local names = { Str = "Strength", Dex = "Dexterity", Int = "Intelligence" }
							local index = spec:GetAttributeIndexForNodeId(id, names[attr] or attr)
							if index > 0 then
								spec:SwitchAttributeNode(id, index)
							else
								table.insert(advisor_state.rejectedConditions, "passiveDelta.attributes." .. id)
							end
						end
						node.alloc = true
						node.allocMode = 0
						spec.allocNodes[id] = node
					else
						spec:DeallocSingleNode(node)
						if node.isAttribute then spec.hashOverrides[id] = nil end
					end
					table.insert(requested, { node = node, add = add })
				end
			end
		end
		update(req.passiveDelta.removed, false)
		update(req.passiveDelta.added, true)
		if #requested > 0 then
			spec:BuildAllDependsAndPaths()
			b.itemsTab:UpdateSockets()
			changed = true
		end
		for _, change in ipairs(requested) do
			local node = change.node
			if (node.alloc == true) == change.add then
				table.insert(delta.applied, node.id)
				if change.add and node.isAttribute and not spec.hashOverrides[node.id] then
					table.insert(advisor_state.unknownAttributeNodes, node.id)
				end
			else
				table.insert(delta.ignored, node.id)
			end
		end
		table.sort(advisor_state.unknownAttributeNodes)
	end

	if type(req.conditions) == "table" and b.configTab and b.configTab.input then
		local condChanged = false
		for varName, val in pairs(req.conditions) do
			local opt = config_option_map()[varName]
			local kind = opt and opt.var == varName and opt.type
			local numeric = kind == "count" or kind == "integer" or kind == "countAllowZero" or kind == "float"
			if (kind == "check" and type(val) == "boolean") or (numeric and type(val) == "number") then
				advisor_state.explicitConditions[varName] = true
				if b.configTab.input[varName] ~= val then
					b.configTab.input[varName] = val
					local ctrl = b.configTab.varControls and b.configTab.varControls[varName]
					if ctrl then
						if type(val) == "boolean" then
							ctrl.state = val
						else
							ctrl.buf = tostring(val)
						end
					end
					condChanged = true
				end
			else
				table.insert(advisor_state.rejectedConditions, varName)
			end
		end
		table.sort(advisor_state.rejectedConditions)
		if condChanged then
			if b.configTab.BuildModList then
				b.configTab:BuildModList()
			end
			changed = true
		end
	end

	local focusSkills = {}
	local rejectedFocus = {}
	if advisor_state.adviceMode then
		local active = woex_effective_weapon_set(b)
		if not req.weaponSet and b.itemsTab.activeItemSet.weaponSet ~= active then
			b.itemsTab.activeItemSet.weaponSet = active
			changed = true
		end
		if changed or b.buildFlag then
			run_frames(b)
			changed = false
		end
		focusSkills, rejectedFocus = validate_focus_skills(b, req.focusSkills)
		if #focusSkills == 0 then focusSkills = pick_default_focus(b) end
		advisor_state.focusReady = true
		local focusSet, mixed
		for _, idx in ipairs(focusSkills) do
			local set = group_calc_weapon_set(b, b.skillsTab.socketGroupList[idx]) or active
			if focusSet and focusSet ~= set then mixed = true end
			focusSet = set
		end
		if focusSet and not mixed and not req.weaponSet and #req.focusSkills > 0 then
			b.itemsTab.activeItemSet.weaponSet = focusSet
			b.mainSocketGroup = focusSkills[1]
			changed = true
		end
		local selected = {}
		for _, idx in ipairs(focusSkills) do
			selected[idx] = true
			table.insert(advisor_state.focusNames, woex_skill_label(b.skillsTab.socketGroupList[idx], idx))
		end
		for idx, group in ipairs(b.skillsTab.socketGroupList) do
			local enabled = selected[idx] or false
			if (group.includeInFullDPS == true) ~= enabled then
				group.includeInFullDPS = enabled
				changed = true
			end
		end
	end
	advisor_state.focusSkills = focusSkills
	advisor_state.rejectedFocusSkills = rejectedFocus
	if b.spec then
		advisor_state.treeVersion = tostring(b.spec.treeVersion or b.spec.curTreeVersion or "")
	end
	return changed
end

local function read_conditions(b)
	local out = {}
	if not b.configTab or not b.configTab.varControls or not b.configTab.input then
		return out
	end
	local varList = load_config_options()
	local varControls = b.configTab.varControls
	local input = b.configTab.input
	for _, varData in ipairs(varList) do
		if type(varData) == "table" and varData.var and not varData.legacy then
			local kind
			if varData.type == "check" then
				kind = "bool"
			elseif varData.type == "count" or varData.type == "integer" or varData.type == "countAllowZero" or varData.type == "float" then
				kind = "number"
			end
			if kind then
				local ctrl = varControls[varData.var]
				if ctrl then
					local shown = false
					if type(ctrl.shown) == "function" then
						local ok, res = pcall(ctrl.shown)
						shown = ok and res and true or false
					elseif ctrl.shown == true then
						shown = true
					end
					if shown or advisor_state.explicitConditions[varData.var] then
						local rawVal = input[varData.var]
						local luaType = kind == "bool" and "boolean" or "number"
						local def = b.configTab.GetDefaultState and b.configTab:GetDefaultState(varData.var, luaType)
						local value
						local isDefault
						if kind == "bool" then
							local defBool = def and true or false
							if rawVal ~= nil then
								value = (rawVal == true)
							else
								value = defBool
							end
							isDefault = (value == defBool)
						else
							local defNum = woex_num(def)
							value = rawVal ~= nil and woex_num(rawVal) or defNum
							isDefault = (value == defNum)
						end
						local label = StripEscapes(tostring(varData.label or varData.var))
						label = label:gsub(":%s*$", ""):match("^%s*(.-)%s*$") or label
						table.insert(out, {
							id = tostring(varData.var),
							label = label,
							value = value,
							kind = kind,
							isDefault = isDefault,
							explicit = advisor_state.explicitConditions[varData.var] == true,
						})
					end
				end
			end
		end
	end
	return out
end

local function is_item_modifiable(item)
	return item ~= nil and not (item.corrupted or item.mirrored or item.sanctified)
end

local function quest_points_for_level(b, charLevel)
	local acts = b.acts
	if type(acts) ~= "table" or #acts == 0 then
		return tonumber(b.maxWeaponSets) or 24
	end
	local lvl = tonumber(charLevel) or 1
	local bestLevel = -1
	local bestPts = 0
	for _, act in ipairs(acts) do
		local al = tonumber(act.level) or 0
		if al <= lvl and al >= bestLevel then
			bestLevel = al
			bestPts = tonumber(act.questPoints) or 0
		end
	end
	return bestPts
end

local function has_asc_class(name)
	return type(name) == "string" and name ~= "" and name ~= "None"
end

local function read_points(b)
	if not b.spec or not b.spec.CountAllocNodes then
		return {
			used = 0,
			available = 0,
			ascendancyUsed = 0,
			ascendancyAvailable = 0,
			secondaryAscendancyUsed = 0,
			secondaryAscendancyAvailable = 0,
			weaponSet1Used = 0,
			weaponSet2Used = 0,
			weaponSet3Used = 0,
			weaponSetAvailable = 0,
			estimated = true,
		}
	end
	local used, ascUsed, secAscUsed, _, ws1, ws2, ws3 = b.spec:CountAllocNodes()
	used = used or 0
	ascUsed = ascUsed or 0
	secAscUsed = secAscUsed or 0
	ws1 = ws1 or 0
	ws2 = ws2 or 0
	ws3 = ws3 or 0
	local maxWs = math.max(ws1, ws2, ws3)
	local sets = b.itemsTab:GetWeaponSetCount()
	local sharedWs = (ws1 + ws2 + ws3) - maxWs
	local normalUsed = used - sharedWs
	local out = (b.calcsTab and b.calcsTab.mainOutput) or {}
	local extra = woex_num(out.ExtraPoints)
	local extraWs = woex_num(out.PassivePointsToWeaponSetPoints)
	local charLevel = tonumber(b.characterLevel) or 1
	local questPts = quest_points_for_level(b, charLevel)
	local maxForLevel = math.max(0, charLevel - 1) + questPts + extra
	local ascMax = has_asc_class(b.spec.curAscendClassName) and 8 or 0
	local secAscMax = has_asc_class(b.spec.curSecondaryAscendClassName) and 8 or 0
	return {
		used = normalUsed,
		available = math.floor(maxForLevel - normalUsed),
		ascendancyUsed = ascUsed,
		ascendancyAvailable = math.max(0, math.floor(ascMax - ascUsed)),
		secondaryAscendancyUsed = secAscUsed,
		secondaryAscendancyAvailable = math.max(0, math.floor(secAscMax - secAscUsed)),
		weaponSetCount = sets,
		weaponSet1Used = ws1,
		weaponSet2Used = ws2,
		weaponSet3Used = ws3,
		weaponSetAvailable = math.floor(questPts + extraWs - maxWs),
		weaponSet1Free = math.max(0, math.floor(questPts + extraWs - ws1)),
		weaponSet2Free = math.max(0, math.floor(questPts + extraWs - ws2)),
		weaponSet3Free = sets == 3 and math.max(0, math.floor(questPts + extraWs - ws3)) or 0,
		estimated = true,
	}
end

local function node_alloc_stats(b, addPath, removeIds)
	local spec = b.spec
	local projected = copyTable(spec.allocNodes, true)
	for _, id in ipairs(removeIds or {}) do projected[id] = nil end
	for _, node in ipairs(addPath or {}) do projected[node.id] = node end
	local used, asc, secondary, _, w1, w2, w3 = spec.CountAllocNodes({ allocNodes = projected, tree = spec.tree })
	return {
		normalUsed = used - w1 - w2 - w3 + math.max(w1, w2, w3),
		ascUsed = asc, secAscUsed = secondary,
		ws1 = w1, ws2 = w2, ws3 = w3,
	}
end

local function weapon_flags_from_env(b, env)
	local calcsMod = b.calcsTab and b.calcsTab.calcs
	local nodesModsList
	if env and env.allocNodes and calcsMod and type(calcsMod.buildModListForNodeList) == "function" then
		local ok, ml = pcall(calcsMod.buildModListForNodeList, env, env.allocNodes, true, true)
		if ok and ml then
			nodesModsList = ml
		end
	end
	local modDB = env and env.modDB
	local function flag(name)
		if nodesModsList and nodesModsList:Flag(nil, name) then
			return true
		end
		if modDB and modDB:Flag(nil, name) then
			return true
		end
		return false
	end
	return {
		giantsBlood = flag("GiantsBlood"),
		instrumentsOfPower = flag("InstrumentsOfPower"),
		lordOfTheWilds = flag("LordOfTheWilds"),
		arcaneArchery = flag("ArcaneArchery"),
	}
end

local function check_weapon_pair_problems(b, env, problems)
	local flags
	local items = b.itemsTab
	for _, slot in ipairs(items.orderedSlots) do
		if slot.weaponSet and slot.slotName:match("^Weapon 2") and slot.selItemId ~= 0 then
			local item = items.items[slot.selItemId]
			if item and not flags then flags = weapon_flags_from_env(b, env) end
			if item and not items:IsItemValidForSlot(item, slot.slotName, items.activeItemSet, flags) then
				problems["weapon:" .. slot.slotName] = slot.slotName .. " cannot be equipped"
			end
		end
	end
end

local function collect_active_augment_counts(b, repSlotName, repSockIdx, repRuneName, activeWs)
	local counts = {}
	local itemsTab = b.itemsTab
	if not itemsTab or not itemsTab.orderedSlots then
		return counts
	end
	for _, slot in ipairs(itemsTab.orderedSlots) do
		local slotName = slot.slotName
		if slotName and not slot.inactive
			and (not slot.weaponSet or slot.weaponSet == activeWs)
			and (slot.weaponSet or woex_slot_is_shown(slot))
			and slot.selItemId and slot.selItemId ~= 0
		then
			local item = itemsTab.items[slot.selItemId]
			if item and item.runes then
				for sockIdx = 1, (item.itemSocketCount or #item.runes) do
					local rname = item.runes[sockIdx]
					if slotName == repSlotName and sockIdx == repSockIdx then
						rname = repRuneName
					end
					if rname and rname ~= "None" then
						counts[rname] = (counts[rname] or 0) + 1
					end
				end
			end
		end
	end
	return counts
end

local function check_set_augments(b, repSlotName, repSockIdx, repRuneName, problems, set)
	if not data or not data.itemMods or not data.itemMods.Runes then
		return
	end
	local counts = collect_active_augment_counts(b, repSlotName, repSockIdx, repRuneName, set)
	local limits = {}
	for runeName, cnt in pairs(counts) do
		local dbAug = data.itemMods.Runes[runeName] or {}
		local _, dbMod = next(dbAug)
		if dbMod and dbMod.limit and dbMod.limit > 0 then
			local limitKey = dbMod.limitId or runeName
			local lim = limits[limitKey]
			if not lim then
				lim = { count = 0, max = dbMod.limit, key = limitKey }
				limits[limitKey] = lim
			end
			lim.count = lim.count + cnt
		end
	end
	for limitKey, lim in pairs(limits) do
		if lim.count > lim.max then
			problems["augment:" .. set .. ":" .. tostring(limitKey)] = "Augment limit exceeded: " .. tostring(limitKey)
		end
	end
end

local function check_augment_limits(b, slot, index, name, problems)
	check_set_augments(b, slot, index, name, problems, woex_effective_weapon_set(b))
	for set in pairs(advisor_state.otherSets) do
		check_set_augments(b, slot, index, name, problems, set)
	end
end

local function lineage_counts(b)
	local lineageCounts = {}
	for _, group in ipairs(b.skillsTab.socketGroupList) do
		if group.enabled ~= false then
			for _, gem in ipairs(group.gemList or {}) do
				local eff = gem.gemData and gem.gemData.grantedEffect
				if gem.enabled ~= false and eff and eff.support and eff.isLineage and not eff.hidden then
					local name = gem.gemData.name or gem.nameSpec
					lineageCounts[name] = (lineageCounts[name] or 0) + 1
				end
			end
		end
	end
	return lineageCounts
end

local ATTRIBUTES = { Str = "Strength", Dex = "Dexterity", Int = "Intelligence" }

local function shortfall(problems, key, label, amount)
	if amount > 0 then
		problems[key] = { label = label .. " short by " .. amount, amount = amount }
	end
end

local function requirements(out, env)
	local req = {}
	for attr in pairs(ATTRIBUTES) do req[attr] = woex_num(out["Req" .. attr]) end
	for key, value in pairs(out) do
		if key:find("RequirementsOn", 1, true) then req[key] = value end
	end
	for _, source in ipairs(env and env.requirementsTable or {}) do
		if source.source == "Support Gems" then
			for attr in pairs(ATTRIBUTES) do req[attr .. "Supports"] = source[attr] or 0 end
		end
	end
	return req
end

local function check_requirements(problems, set, req, out)
	for key, value in pairs(req) do
		local attr = key:sub(1, 3)
		local label = "Weapon set " .. set .. " " .. ATTRIBUTES[attr]
		if key:sub(4) == "Supports" then label = label .. " for supports" end
		shortfall(problems, set .. ":" .. key, label, value - woex_num(out[attr]))
	end
	for _, pool in ipairs({ "Spirit", "Life", "Mana" }) do
		local available = out[pool .. "Unreserved"]
		if available then
			shortfall(problems, set .. ":" .. pool, "Weapon set " .. set .. " unreserved " .. pool,
				(pool == "Life" and 1 or 0) - available)
		end
	end
end

local COST_WARNING_LISTS = {
	"LifeCostWarningList",
	"ManaCostWarningList",
	"WardCostWarningList",
	"RageCostWarningList",
	"ESCostWarningList",
	"LifePercentCostPercentCostWarningList",
	"ManaPercentCostPercentCostWarningList",
}

local function has_new_legality_problem(before, after)
	if not before or not after then
		return false, nil
	end
	local bp = before.problems or {}
	for key, label in pairs(after.problems or {}) do
		if not bp[key] or (type(label) == "table" and label.amount > bp[key].amount) then
			return true, type(label) == "table" and label.label or label
		end
	end
	return false, nil
end

local function capture_legality(b, out, env, opts)
	local problems = {}
	if not out then
		return { problems = problems }
	end
	opts = opts or {}
	local set = woex_effective_weapon_set(b)
	local req = requirements(out, env)
	if opts.isSupportSwap or not advisor_state.baseLegality then
		for name, count in pairs(lineage_counts(b)) do
			if count > advisor_state.maxLineageCount then
				problems["lineage:" .. name] = "Lineage support limit exceeded: " .. name
			end
		end
	end
	check_requirements(problems, set, req, out)
	local result = { problems = problems }
	if has_new_legality_problem(advisor_state.baseLegality, result) then return result end
	for otherSet, base in pairs(advisor_state.otherSets) do
		local other, otherReq = base.out, base.req
		local ov = env and env.override
		local recalc = false
		for node in pairs(ov and ov.addNodes or {}) do
			if type(node) == "table" and (node.allocMode or 0) > 0 then recalc = true end
		end
		for node in pairs(ov and ov.removeNodes or {}) do
			if type(node) == "table" and (node.allocMode or 0) > 0 then recalc = true end
		end
		if recalc and env.weaponSetEnvs and env.weaponSetEnvs[otherSet] then
			local otherEnv = env.weaponSetEnvs[otherSet]
			b.calcsTab.calcs.perform(otherEnv, true)
			other = otherEnv.player.output
			otherReq = requirements(other, otherEnv)
		elseif recalc or (opts.augSlotName and b.itemsTab.slots[opts.augSlotName].weaponSet == otherSet) then
			local change = copyTable(ov or {}, true)
			change.weaponSet = otherSet
			change.mainSocketGroup = base.index
			other = advisor_state.calcFunc(change, false, nil, true)
			otherReq = requirements(other)
		elseif out ~= advisor_state.baseOut then
			other = {}
			for _, key in ipairs({ "Str", "Dex", "Int", "ManaUnreserved", "LifeUnreserved", "SpiritUnreserved" }) do
				other[key] = woex_num(base.out[key]) + woex_num(out[key]) - woex_num(advisor_state.baseOut[key])
			end
		end
		if opts.isSupportSwap then
			otherReq = copyTable(otherReq, true)
			for attr in pairs(ATTRIBUTES) do otherReq[attr .. "Supports"] = req[attr .. "Supports"] end
		end
		check_requirements(problems, otherSet, otherReq, other)
	end
	for _, flag in ipairs(COST_WARNING_LISTS) do
		local list = out[flag]
		if type(list) == "table" and #list > 0 then
			for _, skillName in ipairs(list) do
				problems["cost:" .. flag .. ":" .. tostring(skillName)] = tostring(skillName) .. " cannot pay cost"
			end
		end
	end
	if out.EternalLifeWarning then
		problems["cost:EternalLifeWarning"] = "Eternal Life prevents Life costs"
	end
	if env and env.itemWarnings and b.InsertItemWarnings then
		local warnings = {}
		b.InsertItemWarnings({
			itemsTab = b.itemsTab,
			calcsTab = { mainOutput = out, mainEnv = env },
			controls = { warnings = { lines = warnings } },
		})
		for _, line in ipairs(warnings) do problems[line] = line end
	end
	if not advisor_state.baseLegality then
		check_augment_limits(b, nil, nil, nil, problems)
	end
	if opts.checkWeapons ~= false then
		check_weapon_pair_problems(b, env, problems)
	end
	local charLevel = tonumber(b.characterLevel) or 1
	if opts.repItem and opts.repItem.requirements and woex_num(opts.repItem.requirements.level) > charLevel then
		problems["level:" .. tostring(opts.repSlotName or "item")] = "Item level requirement exceeds character level"
	end
	if opts.runeReq and woex_num(opts.runeReq) > charLevel then
		problems["level:rune:" .. tostring(opts.augSlotName or "")] = "Rune level requirement exceeds character level"
	end
	return result
end

local function call_calc_capture(b, calcFunc, override, useFull, fastOpts, skipEHP)
	local calcsMod = b.calcsTab and b.calcsTab.calcs
	local capturedEnv = nil
	if not calcsMod or type(calcsMod.perform) ~= "function" then
		return calcFunc(override, useFull, fastOpts, skipEHP), nil
	end
	local origPerform = calcsMod.perform
	calcsMod.perform = function(env, ...)
		if not capturedEnv then
			capturedEnv = env
		end
		return origPerform(env, ...)
	end
	local ok, out = pcall(calcFunc, override, useFull, fastOpts, skipEHP)
	calcsMod.perform = origPerform
	if not ok then
		error(out)
	end
	return out, capturedEnv
end

local function get_meta(b)
	local points = read_points(b)
	local occupied, sets = {}, {}
	for _, slot in ipairs(b.itemsTab.orderedSlots) do
		if slot.weaponSet and (slot.selItemId or 0) ~= 0 then occupied[slot.weaponSet] = true end
	end
	for set = 1, points.weaponSetCount or 0 do
		if occupied[set] then table.insert(sets, set) end
	end
	return {
		weaponSetsWithItems = sets,
		characterLevel = b.characterLevel,
		passiveDelta = advisor_state.passiveDelta,
		rejectedConditions = advisor_state.rejectedConditions,
		baselineProblems = advisor_state.baselineProblems,
		focusNames = advisor_state.focusNames,
		buildToken = advisor_state.buildToken,
		treeVersion = advisor_state.treeVersion ~= "" and advisor_state.treeVersion or tostring(b.spec and (b.spec.treeVersion or b.spec.curTreeVersion) or ""),
		focusSkills = advisor_state.focusSkills,
		rejectedFocusSkills = advisor_state.rejectedFocusSkills,
		unknownAttributeNodes = advisor_state.unknownAttributeNodes,
		conditions = read_conditions(b),
		pointsAvailable = points.available,
		points = points,
	}
end

local function ensure_advisor_focus(b)
	if not advisor_state.focusReady then
		if b.buildFlag then
			run_frames(b)
		end
		advisor_state.focusSkills = pick_default_focus(b)
		advisor_state.focusReady = true
	end
end

local DEFENCE_SNAPSHOT_FIELDS = {
	"FireResist", "ColdResist", "LightningResist", "ChaosResist",
	"TotalEHP",
	"PhysicalMaximumHitTaken",
	"FireMaximumHitTaken",
	"ColdMaximumHitTaken",
	"LightningMaximumHitTaken",
	"ChaosMaximumHitTaken",
	"Ward",
	"CharmLimit",
	"sharedMindOverMatter",
	"AnySpecificMindOverMatter",
	"Str",
	"Dex",
	"Int",
	"ReqStr",
	"ReqDex",
	"ReqInt",
	"SpiritUnreserved",
	"ManaUnreserved",
	"LifeUnreserved",
	"LifeCostWarningList",
	"ManaCostWarningList",
	"WardCostWarningList",
	"RageCostWarningList",
	"ESCostWarningList",
	"LifePercentCostPercentCostWarningList",
	"ManaPercentCostPercentCostWarningList",
	"EternalLifeWarning",
}

local function skill_identity_key(sk)
	if not sk or not sk.socketGroup or not sk.activeEffect or not sk.activeEffect.grantedEffect then
		return nil
	end
	return tostring(sk.socketGroup) .. ":" .. tostring(sk.activeEffect.grantedEffect.id or sk.activeEffect.grantedEffect.name or "")
end

local function detect_single_pass_ok(env)
	if not env or not env.player or type(env.player.activeSkillList) ~= "table" then
		return false, nil
	end
	local mainKey = skill_identity_key(env.player.mainSkill)
	if not mainKey then
		return false, nil
	end
	for _, sk in ipairs(env.player.activeSkillList) do
		if sk.socketGroup and sk.socketGroup.includeInFullDPS then
			return skill_identity_key(sk) == mainKey, mainKey
		end
	end
	return false, mainKey
end

local function has_allocated_notable_mod(env)
	if not env or not env.modDB or type(env.modDB.mods) ~= "table" then
		return false
	end
	for _, list in pairs(env.modDB.mods) do
		if type(list) == "table" then
			for _, mod in ipairs(list) do
				if type(mod) == "table" then
					for _, tag in ipairs(mod) do
						if type(tag) == "table" and tag.var == "AllocatedNotable" then
							return true
						end
					end
				end
			end
		end
	end
	return false
end

local function call_single_pass_full(b, override, configChanged)
	local calcsMod = b.calcsTab and b.calcsTab.calcs
	if not calcsMod or type(calcsMod.calcFullDPS) ~= "function" or type(calcsMod.perform) ~= "function" then
		return nil, nil
	end
	local origPerform = calcsMod.perform
	local capturedOut = nil
	local capturedEnv = nil
	local matchedMain = false
	local firstCall = true
	calcsMod.perform = function(env, skipEHP)
		if firstCall then
			firstCall = false
			capturedEnv = env
			matchedMain = (skill_identity_key(env and env.player and env.player.mainSkill) == advisor_state.mainSkillKey)
			local ret = origPerform(env, false)
			if env and env.player and env.player.output then
				capturedOut = {}
				for k, value in pairs(env.player.output) do
					if k:find("RequirementsOn", 1, true) then capturedOut[k] = value end
				end
				for _, k in ipairs(DEFENCE_SNAPSHOT_FIELDS) do
					capturedOut[k] = env.player.output[k]
				end
			end
			return ret
		end
		return origPerform(env, skipEHP)
	end
	local cache = advisor_state.calcCache
	if configChanged then cache = nil end
	local initEnv = calcsMod.initEnv
	if cache and next(advisor_state.otherSets) then
		calcsMod.initEnv = function(build, mode, change, reuse)
			if build == b and change and change.skipWeaponSetContexts and mode == "CALCULATOR" then
				reuse = reuse or cache
			end
			return initEnv(build, mode, change, reuse)
		end
	end
	local ok, fullDPS = pcall(calcsMod.calcFullDPS, b, "CALCULATOR", override, cache)
	calcsMod.initEnv = initEnv
	calcsMod.perform = origPerform
	if not ok or type(fullDPS) ~= "table" or not capturedOut or not matchedMain then
		return nil, nil
	end
	capturedOut.SkillDPS = fullDPS.skills
	capturedOut.FullDPS = fullDPS.combinedDPS
	capturedOut.FullDotDPS = fullDPS.TotalDotDPS
	return capturedOut, capturedEnv
end

local function call_advisor_calc(b, calcFunc, override, useFull)
	if not advisor_state.slow and useFull and advisor_state.canSinglePass and not (override and override.mainSocketGroup) then
		local spOut, spEnv = call_single_pass_full(b, override)
		if spOut then
			return spOut, spEnv
		end
	end
	return call_calc_capture(b, calcFunc, override, useFull)
end

local function ensure_calc(b)
	ensure_advisor_focus(b)
	if not advisor_state.calcFunc or not advisor_state.baseOut then
		local calcsMod = b.calcsTab and b.calcsTab.calcs
		local calcFunc, baseOut
		if advisor_state.adviceMode then
			calcFunc, baseOut = b.calcsTab:GetMiscCalculator()
		elseif calcsMod and type(calcsMod.getMiscCalculator) == "function" then
			calcFunc, baseOut = calcsMod.getMiscCalculator(b)
		else
			calcFunc, baseOut = b.calcsTab:GetMiscCalculator()
		end
		if not calcFunc or not baseOut then
			error("PoB2 calculator is unavailable for the loaded build")
		end
		advisor_state.melee = #advisor_state.focusSkills > 0
		advisor_state.focusSets = {}
		for _, idx in ipairs(advisor_state.focusSkills) do
			local group = b.skillsTab.socketGroupList[idx]
			local skill = group.displaySkillList[group.mainActiveSkill or 1] or group.displaySkillList[1]
			if not (skill and skill.skillTypes and skill.skillTypes[SkillType.Melee]) then advisor_state.melee = false end
			advisor_state.focusSets[group_calc_weapon_set(b, group) or woex_effective_weapon_set(b)] = true
		end
		advisor_state.calcFunc = calcFunc
		advisor_state.baseOut = baseOut
		if #advisor_state.focusSkills > 0 then
			advisor_state.useFull = true
			advisor_state.dpsUnavailable = woex_num(baseOut.FullDPS) <= 0
		else
			advisor_state.useFull = false
			advisor_state.dpsUnavailable = false
		end
		local _, baseEnv = call_calc_capture(b, calcFunc, nil, advisor_state.useFull)
		advisor_state.baseEnv = baseEnv
		local spOk, mainKey = detect_single_pass_ok(baseEnv)
		advisor_state.canSinglePass = spOk
		if spOk and not advisor_state.slow then
			local _, playerDB, enemyDB, minionDB = calcsMod.initEnv(b, "CALCULATOR")
			advisor_state.calcCache = { cachedPlayerDB = playerDB, cachedEnemyDB = enemyDB, cachedMinionDB = minionDB }
		end
		advisor_state.mainSkillKey = mainKey
		advisor_state.hasAllocatedNotableMod = has_allocated_notable_mod(baseEnv)
		local maxLineage = 1
		if baseEnv and baseEnv.modDB then
			local ml = baseEnv.modDB:Sum("BASE", nil, "MaxLineageCount")
			if ml and ml >= 1 then
				maxLineage = ml
			end
		end
		advisor_state.maxLineageCount = maxLineage
		local active = woex_effective_weapon_set(b)
		for _, slot in ipairs(b.itemsTab.orderedSlots) do
			local set = slot.weaponSet
			if set and set ~= active and not advisor_state.otherSets[set] and (slot.selItemId or 0) ~= 0 then
				local index
				for idx, group in ipairs(b.skillsTab.socketGroupList) do
					if group.enabled ~= false and group_calc_weapon_set(b, group) == set then
						index = idx
						break
					end
				end
				local out, env = call_calc_capture(b, calcFunc, { weaponSet = set, mainSocketGroup = index }, false, nil, true)
				advisor_state.otherSets[set] = { out = out, req = requirements(out, env), index = index }
			end
		end
		advisor_state.baseLegality = capture_legality(b, baseOut, baseEnv)
		local seen = {}
		for _, problem in pairs(advisor_state.baseLegality.problems) do
			push_unique(advisor_state.baselineProblems, seen, type(problem) == "table" and problem.label or problem)
		end
		if #advisor_state.unknownAttributeNodes > 0 then
			table.insert(advisor_state.baselineProblems, "Attribute choices are unknown. Requirements are unverified.")
		end
		table.sort(advisor_state.baselineProblems)
	end
	return advisor_state.calcFunc, advisor_state.baseOut, advisor_state.useFull, advisor_state.dpsUnavailable
end

local function node_ids_sorted(nodes)
	local ids = {}
	for _, n in ipairs(nodes) do
		table.insert(ids, n.id)
	end
	table.sort(ids)
	return ids
end

local function node_set_from_list(nodes)
	local set = {}
	for _, n in ipairs(nodes) do
		set[n] = true
	end
	return set
end

local function is_unlock_locked(b, node)
	if not node.unlockConstraint or not node.unlockConstraint.nodes then
		return false
	end
	for _, unlockNodeId in ipairs(node.unlockConstraint.nodes) do
		local unlockNode = b.spec.nodes[unlockNodeId]
		if unlockNode and unlockNode.ascendancyName and not unlockNode.alloc then
			return true
		end
	end
	return false
end

local function build_passive_candidates(b)
	local spec = b.spec
	local granted = b.calcsTab.mainEnv.grantedPassives or {}
	local pts = read_points(b)
	local base = node_alloc_stats(b)
	local list, shared, modes = {}, {}, { [0] = setmetatable({ allocMode = 0 }, { __index = spec }) }
	for set in pairs(advisor_state.focusSets) do
		if base.ws1 + base.ws2 + base.ws3 > 0 then
			modes[set] = setmetatable({ allocMode = set }, { __index = spec })
		end
	end
	local function add(node, mode, view)
		local root = node.pathRoot
		if mode == 0 and (node.isOnlyWeaponSet or root and not spec:CanPathThroughAllocMode(0, root)) then return end
		if mode > 0 and (node.ascendancyName or node.type == "Keystone" or node.type == "Socket" or node.containJewelSocket) then return end
		local path = view:GetEffectiveAllocationPath(node)
		if not path or #path == 0 or #path > MAX_PASSIVE_DIST then return end
		for _, n in ipairs(path) do if n.isFreeAllocate ~= nil then return end end
		local swapOnly = false
		if mode > 0 then
			local free = pts["weaponSet" .. mode .. "Free"]
			swapOnly = #path > free or free <= pts.weaponSetAvailable and root and root.allocMode == 0 and not node.isOnlyWeaponSet
			if swapOnly and #path > base["ws" .. mode] then return end
			local assigned = {}
			for i, n in ipairs(path) do assigned[i] = setmetatable({ allocMode = mode }, { __index = n }) end
			path = assigned
		end
		local after = node_alloc_stats(b, path)
		local asc = after.ascUsed - base.ascUsed
		local sec = after.secAscUsed - base.secAscUsed
		if asc > pts.ascendancyAvailable or sec > pts.secondaryAscendancyAvailable then return end
		local cost = after.normalUsed - base.normalUsed
		local entry = {
			node = node, path = path, ids = node_ids_sorted(path), mode = mode, swapOnly = swapOnly,
			key = (mode > 0 and mode .. ":" or "") .. node.id,
			points = cost + asc + sec, needsPoints = math.max(0, cost - math.max(0, pts.available)),
		}
		if mode == 0 then shared[node.id] = entry end
		table.insert(list, entry)
	end
	for id, n in pairs(spec.nodes) do
		local kind = n.type
		if not n.alloc and not granted[id] and not n.isOnlyImage and not n.isMultipleChoiceOption and not n.isAttribute and n.isFreeAllocate == nil
			and (kind == "Notable" or kind == "Keystone" or kind == "Socket" or kind == "Normal" and n.pathDist == 1)
			and n.path and n.pathDist and n.pathDist > 0 and n.pathDist <= MAX_PASSIVE_DIST
			and (not n.ascendancyName or n.ascendancyName == spec.curAscendClassName or n.ascendancyName == spec.curSecondaryAscendClassName)
			and not is_unlock_locked(b, n)
		then
			for mode, view in pairs(modes) do add(n, mode, view) end
		end
	end
	for _, entry in ipairs(list) do
		local common = shared[entry.node.id]
		if entry.swapOnly and common and table.concat(common.ids, ",") == table.concat(entry.ids, ",") then
			entry.estimate = common
		end
	end
	table.sort(list, function(a, c)
		if a.needsPoints ~= c.needsPoints then return a.needsPoints < c.needsPoints end
		if a.node.type ~= c.node.type and (a.node.type == "Socket" or c.node.type == "Socket") then return c.node.type == "Socket" end
		if #a.path ~= #c.path then return #a.path < #c.path end
		return a.key < c.key
	end)
	return list
end

local function refund_group(spec, node)
	local group = {}
	for _, dep in ipairs(node.depends) do
		if not dep.alloc or dep.type == "ClassStart" or dep.type == "AscendClassStart" then return end
		table.insert(group, dep)
	end
	if (node.allocMode or 0) == 0 then
		for _, dep in ipairs(group) do dep.alloc = false end
		for _, other in pairs(spec.allocNodes) do
			if other.alloc and (other.allocMode or 0) > 0 then
				local visited = {}
				local connected = spec:FindStartFromNode(other, visited)
				for _, seen in ipairs(visited) do seen.visited = false end
				if not connected then table.insert(group, other) end
			end
		end
		for _, dep in ipairs(group) do dep.alloc = true end
	end
	return group
end

local function build_refund_candidates(b)
	local spec = b.spec
	local granted = (b.calcsTab and b.calcsTab.mainEnv and b.calcsTab.mainEnv.grantedPassives) or {}
	local baseAlloc = node_alloc_stats(b, nil, nil)
	local seen = {}
	local list = {}
	for nodeId, node in pairs(spec.allocNodes) do
		if not granted[nodeId]
			and node.type ~= "ClassStart" and node.type ~= "AscendClassStart"
			and not node.isFreeAllocate and not node.isMultipleChoiceOption
			and type(node.depends) == "table" and #node.depends > 0
		then
			local group = refund_group(spec, node)
			if group and #group <= 12 then
				local ids = node_ids_sorted(group)
				local key = table.concat(ids, ",")
				if not seen[key] then
					seen[key] = true
					local afterAlloc = node_alloc_stats(b, nil, ids)
					local freed = baseAlloc.normalUsed - afterAlloc.normalUsed + baseAlloc.ascUsed - afterAlloc.ascUsed
						+ baseAlloc.secAscUsed - afterAlloc.secAscUsed
					local mode = node.allocMode or 0
					for _, dep in ipairs(group) do
						if dep.allocMode ~= mode then mode = 0 end
					end
					if freed > 0 or mode > 0 and advisor_state.focusSets[mode] then
						table.insert(list, {
							node = node,
							depends = group, mode = mode,
							points = freed,
							ids = ids,
							key = key,
							normalFreed = math.max(0, baseAlloc.normalUsed - afterAlloc.normalUsed),
							ascFreed = math.max(0, baseAlloc.ascUsed - afterAlloc.ascUsed),
							secAscFreed = math.max(0, baseAlloc.secAscUsed - afterAlloc.secAscUsed),
						})
					end
				end
			end
		end
	end
	table.sort(list, function(a, c)
		if a.points ~= c.points then
			return a.points < c.points
		end
		return a.key < c.key
	end)
	return list
end

local function measure_options(b, row, override, weakest, useFull)
	if not row.conditional or not row.measured or #row.assumes == 0 or not override then return row end
	if row.dpsPct <= 0 and row.ehpPct <= 0 and row.weakestHitPct <= 0 then return row end
	local checks, input, saved = {}, b.configTab.input, {}
	for _, note in ipairs(row.assumes) do
		local option = advisor_state.cache.assumptions[note]
		if not option or option.value ~= false then return row end
		table.insert(checks, option)
	end
	local original = { dpsPct = row.dpsPct, ehpPct = row.ehpPct, maxHit = row.maxHit, weakestHitPct = row.weakestHitPct }
	local low = original
	local function gain(g) return g.dpsPct + (g.ehpPct + g.weakestHitPct) * 0.5 end
	local function flipped_calc(change)
		if not advisor_state.slow and useFull and advisor_state.canSinglePass then
			local out = call_single_pass_full(b, change, true)
			if out then return out end
		end
		return advisor_state.calcFunc(change, useFull)
	end
	local function trial(options)
		local ids = {}
		for _, opt in ipairs(options) do
			saved[opt.id] = input[opt.id]
			input[opt.id] = true
			table.insert(ids, opt.id)
		end
		b.configTab:BuildModList()
		local key = table.concat(ids, ",")
		local base = advisor_state.cache.flipped[key]
		if not base then
			base = flipped_calc(nil)
			advisor_state.cache.flipped[key] = base
		end
		local result = flipped_calc(override)
		local d, e, hits, w, lost, _, losses = compute_deltas(result, base, raw_max_hits(base), weakest, useFull)
		local other = { statLosses = losses, dpsPct = d, ehpPct = e, maxHit = hits, weakestHitPct = w }
		if #lost > 0 or (original.dpsPct > 0.00001 and d <= 0) or (original.ehpPct > 0.00001 and e <= 0)
			or (original.weakestHitPct > 0.00001 and w <= 0) or gain(other) <= 0 then return false end
		if gain(other) < gain(low) - 0.00001 then
			low = other
		end
		for _, opt in ipairs(options) do input[opt.id] = saved[opt.id] end
		return true, gain(other)
	end
	local function measure()
		local labels = {}
		for _, opt in ipairs(checks) do
			local holds, g = trial({ opt })
			if not holds then return end
			if math.abs(g - gain(original)) > 0.0001 then
				table.insert(labels, opt.label:gsub("%?$", "") .. (g > gain(original) and " = yes" or " = no"))
			end
		end
		if #checks > 1 and not trial(checks) then return end
		if low ~= original then
			row.original = original
			for k, v in pairs(low) do row[k] = v end
		end
		if #labels > 0 then row.detail = row.detail .. " · more when " .. table.concat(labels, ", ") end
		row.checkedOptions = checks
		row.conditional = false
		row.assumes = {}
	end
	local ok, err = pcall(measure)
	for _, opt in ipairs(checks) do input[opt.id] = saved[opt.id] end
	b.configTab:BuildModList()
	if not ok then error(err) end
	return row
end

local function passive_result(b, entry, calcFunc, useFull)
	local cache = advisor_state.cache
	cache.paths = cache.paths or {}
	local key = (entry.swapOnly and "estimate:" or "") .. entry.mode .. ":" .. table.concat(entry.ids, ",")
	if not advisor_state.slow and cache.paths[key] then return cache.paths[key] end
	local out, env = call_advisor_calc(b, calcFunc, { addNodes = node_set_from_list(entry.path) }, useFull)
	local leg = not entry.swapOnly and capture_legality(b, out, env, { checkWeapons = true })
	local result = { FullDPS = out.FullDPS, CombinedDPS = out.CombinedDPS, illegal = has_new_legality_problem(advisor_state.baseLegality, leg) }
	for _, k in ipairs(DEFENCE_SNAPSHOT_FIELDS) do result[k] = out[k] end
	if not advisor_state.slow then cache.paths[key] = result end
	return result
end

local function eval_passive_entry(b, entry, calcFunc, baseOut, baseRawHits, weakest, useFull, out)
	out = out or passive_result(b, entry, calcFunc, useFull)
	if out.illegal then
		advisor_state.droppedLegality = advisor_state.droppedLegality + 1
		return nil
	end
	local dpsPct, ehpPct, maxHit, weakestPct, immLost, immGained, losses = compute_deltas(out, baseOut, baseRawHits, weakest, useFull)
	local measured = is_row_measured(dpsPct, ehpPct, maxHit, immLost, immGained)
	if measured and #entry.path > 1 and (dpsPct > 0 or ehpPct > 0 or weakestPct > 0 or entry.swapOnly) then
		local prefix = { unpack(entry.path, 2) }
		local kept = copyTable(entry, true)
		kept.path, kept.node, kept.ids = prefix, prefix[1], node_ids_sorted(prefix)
		local shorter = passive_result(b, kept, calcFunc, useFull)
		local d, e, hits, _, lost, gained = compute_deltas(out, shorter, raw_max_hits(shorter), weakest, useFull)
		if not shorter.illegal and not is_row_measured(d, e, hits, lost, gained) then
			kept.points = math.max(0, entry.points - 1)
			kept.needsPoints = math.max(0, entry.needsPoints - 1)
			kept.key = (entry.mode > 0 and entry.mode .. ":" or "") .. kept.node.id
			return eval_passive_entry(b, kept, calcFunc, baseOut, baseRawHits, weakest, useFull, shorter)
		end
	end
	if entry.swapOnly then
		return { measured = measured, addNodes = entry.ids, dpsPct = dpsPct, ehpPct = ehpPct, maxHit = maxHit, points = #entry.ids }
	end
	local assumes, seenAssumes = {}, {}
	unset_config_assumptions_for_nodes(b, entry.path, assumes, seenAssumes)
	local cond = check_ehp_discontinuity(out, baseOut, ehpPct, maxHit, assumes, seenAssumes) or #assumes > 0
	local node = entry.node
	local detail = tostring(node.type or "Notable")
	if node.type == "Normal" and node.sd and #node.sd > 0 then detail = table.concat(node.sd, ", ") end
	if entry.mode > 0 then
		detail = detail .. " · " .. #entry.path .. " set " .. (#entry.path == 1 and "slot" or "slots")
	end
	if node.ascendancyName then
		detail = tostring(node.ascendancyName) .. " " .. detail
	end
	detail = detail .. " (" .. entry.points .. (entry.points == 1 and " pt)" or " pts)")
	if entry.needsPoints and entry.needsPoints > 0 then
		detail = detail .. " · needs " .. entry.needsPoints .. (entry.needsPoints == 1 and " more point" or " more points")
	end
	if not measured then
		detail = detail .. " · Not measured"
	end
	return measure_options(b, {
		id = "passive:" .. entry.key,
		weaponSet = entry.mode > 0 and entry.mode or nil,
		kind = "passives",
		title = (entry.mode > 0 and "Weapon set " .. entry.mode .. " · " or "") .. tostring(node.dn or ("Node " .. tostring(node.id))),
		detail = detail,
		addNodes = entry.ids,
		removeNodes = {},
		points = entry.points,
		needsPoints = entry.needsPoints or 0,
		dpsPct = dpsPct,
		ehpPct = ehpPct,
		maxHit = maxHit,
		weakestHitPct = weakestPct,
		conditional = cond,
		assumes = assumes,
		measured = measured,
		statLosses = losses,
		immunityLost = immLost,
		immunityGained = immGained,
		cost = {},
	}, { addNodes = node_set_from_list(entry.path) }, weakest, useFull)
end

local function removed_stats(nodes)
	local lines = {}
	for _, node in ipairs(nodes) do
		for _, line in ipairs(node.sd or {}) do
			table.insert(lines, StripEscapes(line))
		end
	end
	return #lines > 0 and lines or nil
end

local function refund_title(entry)
	local names = {}
	for _, node in ipairs(entry.depends) do
		if node.type == "Notable" or node.type == "Keystone" then table.insert(names, node.dn) end
	end
	table.sort(names)
	if #names == 0 then names[1] = entry.node.dn end
	local rest = #entry.ids - #names
	local title = table.concat(names, ", ")
	if rest == 0 then return title end
	return title .. " and " .. rest .. (rest == 1 and " more node" or " more nodes")
end

local function eval_refund_entry(b, entry, calcFunc, baseOut, baseRawHits, weakest, useFull)
	local out, env = call_advisor_calc(b, calcFunc, { removeNodes = node_set_from_list(entry.depends) }, useFull)
	local leg = capture_legality(b, out, env, { checkWeapons = true })
	if has_new_legality_problem(advisor_state.baseLegality, leg) then
		advisor_state.droppedLegality = advisor_state.droppedLegality + 1
		return nil
	end
	local dpsPct, ehpPct, maxHit, weakestPct, immLost, immGained, losses = compute_deltas(out, baseOut, baseRawHits, weakest, useFull)
	local measured = is_row_measured(dpsPct, ehpPct, maxHit, immLost, immGained)
	local node = entry.node
	local title = refund_title(entry)
	local unmeasured = 0
	local memo = advisor_state.cache.notableMeasured or {}
	advisor_state.cache.notableMeasured = memo
	for _, dep in ipairs(entry.depends) do
		if dep.type == "Notable" or dep.type == "Keystone" then
			if #entry.ids == 1 then memo[dep.id] = measured end
			if memo[dep.id] == nil then
				local solo = call_advisor_calc(b, calcFunc, { removeNodes = { [dep] = true } }, useFull)
				local d, e, hits, _, lost, gained = compute_deltas(solo, baseOut, baseRawHits, weakest, useFull)
				memo[dep.id] = is_row_measured(d, e, hits, lost, gained)
			end
			if not memo[dep.id] then unmeasured = unmeasured + 1 end
		end
	end
	local assumes, seen = {}, {}
	unset_config_assumptions_for_nodes(b, entry.depends, assumes, seen)
	check_ehp_discontinuity(out, baseOut, ehpPct, maxHit, assumes, seen)
	local detail
	if entry.ascFreed and entry.ascFreed > 0 then
		detail = "Refund " .. entry.ascFreed .. (entry.ascFreed == 1 and " ascendancy pt" or " ascendancy pts")
	elseif entry.secAscFreed and entry.secAscFreed > 0 then
		detail = "Refund " .. entry.secAscFreed .. (entry.secAscFreed == 1 and " secondary ascendancy pt" or " secondary ascendancy pts")
	else
		detail = "Refund " .. entry.normalFreed .. (entry.normalFreed == 1 and " pt" or " pts")
	end
	if unmeasured > 0 then
		measured = false
		detail = detail .. " · contains " .. unmeasured .. " unmeasured " .. (unmeasured == 1 and "passive" or "passives")
	end
	if node.ascendancyName then
		detail = tostring(node.ascendancyName) .. " · " .. detail
	end
	if not measured then
		detail = detail .. " · Not measured"
	end
	if #immLost > 0 then
		detail = detail .. " · Loses " .. table.concat(immLost, "/") .. " immunity"
	end
	return {
		id = "refund:" .. entry.key,
		kind = "refunds",
		title = title,
		detail = detail,
		addNodes = {},
		removeNodes = entry.ids,
		givesUp = removed_stats(entry.depends),
		points = entry.points,
		needsPoints = 0,
		dpsPct = dpsPct,
		ehpPct = ehpPct,
		maxHit = maxHit,
		weakestHitPct = weakestPct,
		conditional = #assumes > 0,
		assumes = assumes,
		measured = measured,
		statLosses = losses,
		immunityLost = immLost,
		immunityGained = immGained,
		cost = {},
	}
end

local function pick_top_indices(rows, scoreFn, limit, outSet, outList)
	local ranked = {}
	for i, row in ipairs(rows) do
		table.insert(ranked, { idx = i, score = scoreFn(row) })
	end
	table.sort(ranked, function(a, c)
		if a.score ~= c.score then
			return a.score > c.score
		end
		return a.idx < c.idx
	end)
	local added = 0
	for _, item in ipairs(ranked) do
		if added >= limit then
			break
		end
		if not outSet[item.idx] then
			outSet[item.idx] = true
			table.insert(outList, item.idx)
			added = added + 1
		end
	end
end

local function add_connects_after_remove(spec, addPath, removeIdSet)
	for _, node in ipairs(addPath) do
		if node.linked then
			for _, neighbor in ipairs(node.linked) do
				if neighbor.alloc and spec:CanPathThroughAllocMode(node.allocMode or 0, neighbor) and not removeIdSet[neighbor.id] then
					return true
				end
			end
		end
	end
	return false
end

local function build_swap_pairs(b, addEntries, addRows, refundEntries, refundRows, weakest)
	local topAddSet, topAdds = {}, {}
	local survFn = function(r)
		local mh = r.maxHit and r.maxHit[weakest] or 0
		return (r.ehpPct + mh) / math.max(1, r.points)
	end
	local dpsFn = function(r)
		return r.dpsPct / math.max(1, r.points)
	end
	local balFn = function(r)
		local mh = r.maxHit and r.maxHit[weakest] or 0
		return (r.dpsPct + 0.5 * (r.ehpPct + mh)) / math.max(1, r.points)
	end
	pick_top_indices(addRows, dpsFn, SWAP_TOP_ADDS_PER_METRIC, topAddSet, topAdds)
	pick_top_indices(addRows, survFn, SWAP_TOP_ADDS_PER_METRIC, topAddSet, topAdds)
	pick_top_indices(addRows, balFn, SWAP_TOP_ADDS_PER_METRIC, topAddSet, topAdds)

	local topRefSet, topRefs = {}, {}
	pick_top_indices(refundRows, dpsFn, SWAP_TOP_REFUNDS_PER_METRIC, topRefSet, topRefs)
	pick_top_indices(refundRows, survFn, SWAP_TOP_REFUNDS_PER_METRIC, topRefSet, topRefs)
	pick_top_indices(refundRows, balFn, SWAP_TOP_REFUNDS_PER_METRIC, topRefSet, topRefs)

	local pairsList = {}
	local seen = {}
	local baseAlloc = node_alloc_stats(b, nil, nil)
	for i, ref in ipairs(refundEntries) do
		if ref.mode > 0 and not topRefSet[i] then table.insert(topRefs, i) end
	end
	for _, ai in ipairs(topAdds) do
		local addE = addEntries[ai]
		local addIdSet = {}
		for _, id in ipairs(addE.ids) do
			addIdSet[id] = true
		end
		for _, ri in ipairs(topRefs) do
			local refE = refundEntries[ri]
			local disjoint = true
			local refIdSet = {}
			for _, id in ipairs(refE.ids) do
				refIdSet[id] = true
				if addIdSet[id] then
					disjoint = false
					break
				end
			end
			if disjoint and addE.mode == refE.mode and #addE.path == #refE.ids and add_connects_after_remove(b.spec, addE.path, refIdSet) then
				local afterAlloc = node_alloc_stats(b, addE.path, refE.ids)
				if afterAlloc.normalUsed == baseAlloc.normalUsed and afterAlloc.ascUsed == baseAlloc.ascUsed
					and afterAlloc.secAscUsed == baseAlloc.secAscUsed and afterAlloc.ws1 == baseAlloc.ws1
					and afterAlloc.ws2 == baseAlloc.ws2 and afterAlloc.ws3 == baseAlloc.ws3 then
					local pairKey = addE.key .. ":" .. refE.key
					if not seen[pairKey] then
						seen[pairKey] = true
						table.insert(pairsList, {
							addEntry = addE,
							refEntry = refE,
							key = pairKey, estimate = balFn(addRows[ai]) + balFn(refundRows[ri]),
						})
					end
				end
			end
		end
	end
	table.sort(pairsList, function(a, c)
		if a.estimate ~= c.estimate then return a.estimate > c.estimate end
		return a.key < c.key
	end)
	while #pairsList > 60 do table.remove(pairsList) end
	return pairsList
end

local function clone_item_with_anoint(baseRaw, notableName)
	local item = new("Item"):Item(baseRaw)
	local listName, idx = find_existing_anoint(item)
	if listName and idx and type(item[listName]) == "table" then
		table.remove(item[listName], idx)
	end
	if not item.enchantModLines then
		item.enchantModLines = {}
	end
	table.insert(item.enchantModLines, 1, { enchant = true, line = "Allocates " .. notableName })
	item:BuildAndParseRaw()
	return item
end

local function build_anoint_candidates(b)
	local slot = b.itemsTab and b.itemsTab.slots and b.itemsTab.slots["Amulet"]
	local item = slot and slot.selItemId and slot.selItemId ~= 0 and b.itemsTab.items[slot.selItemId]
	if not item then
		return { baseRaw = nil, list = {}, note = "No amulet equipped." }
	end
	if not is_item_modifiable(item) then
		local reason = item.mirrored and "mirrored" or item.corrupted and "corrupted" or "sanctified"
		return { baseRaw = nil, list = {}, note = "Amulet is " .. reason .. " and cannot be anointed." }
	end
	local _, _, currentAnoint = find_existing_anoint(item)
	local emotionMap = get_emotion_map()
	local nameCount = {}
	local nodeIds = {}
	for nodeId, node in pairs(b.spec.nodes) do
		if type(node.recipe) == "table" and #node.recipe > 0 and node.dn then
			local key = tostring(node.dn):lower()
			nameCount[key] = (nameCount[key] or 0) + 1
			table.insert(nodeIds, nodeId)
		end
	end
	table.sort(nodeIds)
	local list = {}
	for _, nodeId in ipairs(nodeIds) do
		local node = b.spec.nodes[nodeId]
		if not node.alloc and node.dn ~= currentAnoint then
			if nameCount[node.dn:lower()] == 1 and node.dn:match("^%s*(.-)%s*$") == node.dn then
				local counts = {}
				for _, token in ipairs(node.recipe) do
					local metaId = emotionMap[token]
					if metaId then
						counts[metaId] = (counts[metaId] or 0) + 1
					end
				end
				local cost = {}
				for metaId, qty in pairs(counts) do
					table.insert(cost, { itemId = metaId, qty = qty })
				end
				table.sort(cost, function(a, c) return a.itemId < c.itemId end)
				table.insert(list, {
					nodeId = nodeId,
					name = node.dn,
					recipe = node.recipe,
					cost = cost,
				})
			end
		end
	end
	table.sort(list, function(a, c)
		if a.name ~= c.name then
			return a.name < c.name
		end
		return a.nodeId < c.nodeId
	end)
	local baseRaw = item:BuildRaw()
	return {
		baseRaw = baseRaw,
		itemKey = __woex_hash(baseRaw),
		currentAnoint = currentAnoint,
		list = list,
	}
end

local function can_rebuild_runes(item, replaced)
	for index, rune in ipairs(item.runes or {}) do
		if index ~= replaced and rune ~= "None" and not data.itemMods.Runes[rune] then return false end
	end
	return true
end

local function build_rune_candidates(b)
	local itemsTab = b.itemsTab
	if not itemsTab or not itemsTab.orderedSlots then
		return {}
	end
	local list = {}
	for _, slot in ipairs(itemsTab.orderedSlots) do
		local slotName = slot.slotName
		if slotName and (slot.weaponSet and advisor_state.focusSets[slot.weaponSet]
				or not slot.weaponSet and not slot.inactive and woex_slot_is_shown(slot))
			and slot.selItemId and slot.selItemId ~= 0
		then
			local item = itemsTab.items[slot.selItemId]
			if item and is_item_modifiable(item) and item.itemSocketCount and item.itemSocketCount > 0 and itemsTab.GetValidRunesForItem then
				local okRunes, validRunes = pcall(function() return itemsTab:GetValidRunesForItem(item) end)
				if okRunes and type(validRunes) == "table" then
					local charLevel = tonumber(b.characterLevel) or 1
					local baseRaw = item.raw or item:BuildRaw()
					local itemKey = __woex_hash(baseRaw)
					local seenCurrent, linesByRune = {}, {}
					for _, rune in ipairs(validRunes) do
						if rune.name then linesByRune[rune.name] = rune.lines end
					end
					for sockIdx = 1, item.itemSocketCount do
						local current = (item.runes and item.runes[sockIdx]) or "None"
						local socketBound = itemsTab.IsSocketBoundRune and itemsTab:IsSocketBoundRune(item, current, validRunes) or false
						if not socketBound and not seenCurrent[current] and can_rebuild_runes(item, sockIdx) then
							seenCurrent[current] = true
							local givesUp = filter_bonded_lines(b, item, linesByRune[current])
							for _, rune in ipairs(validRunes) do
								local runeReq = tonumber(rune.req) or 0
								if rune.name and rune.name ~= "None" and rune.name ~= current and not rune.isSocketBound and runeReq <= charLevel then
									local augProblems = {}
									check_augment_limits(b, slotName, sockIdx, rune.name, augProblems)
									if not has_new_legality_problem(advisor_state.baseLegality, { problems = augProblems }) then
										table.insert(list, {
											slotName = slotName,
											weaponSet = slot.weaponSet,
											sockIdx = sockIdx,
											current = current,
											baseRaw = baseRaw,
											itemKey = itemKey,
											runeName = rune.name,
											runeReq = runeReq,
											runeLines = filter_bonded_lines(b, item, rune.lines or {}),
											originalLines = item.runeModLines,
											givesUp = #givesUp > 0 and givesUp or nil,
											cost = { { itemId = rune.name, qty = 1 } },
										})
									end
								end
							end
						end
					end
				end
			end
		end
	end
	return list
end

local function clone_item_with_rune(baseRaw, sockIdx, runeName)
	local item = new("Item"):Item(baseRaw)
	if not item.runes then
		item.runes = {}
	end
	item.runes[sockIdx] = runeName
	item:UpdateRunes()
	item:BuildModList()
	return item
end

local function build_support_candidates(b)
	local list = {}
	local groups = b.skillsTab and b.skillsTab.socketGroupList
	local allGems = b.data and b.data.gems
	local calcLib = b.calcsTab and b.calcsTab.calcs and b.calcsTab.calcs.calcLib or _G.calcLib
	if not groups or not allGems or not calcLib or not calcLib.canGrantedEffectSupportActiveSkill then
		return list
	end
	local lineage = lineage_counts(b)
	local showLegacy = b.skillsTab and b.skillsTab.showLegacyGems and true or false
	for _, groupIdx in ipairs(advisor_state.focusSkills) do
		local group = groups[groupIdx]
		if group and group.enabled ~= false and type(group.gemList) == "table" and type(group.displaySkillList) == "table" and #group.displaySkillList > 0 then
			local groupLabel = woex_skill_label(group, groupIdx)
			local compatible = {}
			for _, gemData in pairs(allGems) do
				local eff = gemData.grantedEffect
				if eff and eff.support
					and (advisor_state.slow or not eff.isLineage or (lineage[gemData.name] or 0) < advisor_state.maxLineageCount
						or advisor_state.baseLegality.problems["lineage:" .. gemData.name])
					and (showLegacy or not eff.legacy)
					and not eff.hidden
					and not eff.fromItem
					and not eff.fromTree
				then
					for _, activeSkill in ipairs(group.displaySkillList) do
						local okCan, canSup = pcall(calcLib.canGrantedEffectSupportActiveSkill, eff, activeSkill)
						if okCan and canSup then
							table.insert(compatible, gemData)
							break
						end
					end
				end
			end
			table.sort(compatible, function(a, c)
				return tostring(a.name or "") < tostring(c.name or "")
			end)
			for gemSlotIdx, gem in ipairs(group.gemList) do
				if gem.enabled ~= false and gem.gemData and gem.gemData.grantedEffect and gem.gemData.grantedEffect.support then
					local otherNames = {}
					local otherFamilies = {}
					for otherIdx, other in ipairs(group.gemList) do
						if otherIdx ~= gemSlotIdx and other.enabled ~= false and other.gemData then
							if other.gemData.name then
								otherNames[other.gemData.name] = true
							end
							if other.gemData.gemFamily then
								otherFamilies[other.gemData.gemFamily] = true
							end
						end
					end
					local oldName = tostring(gem.nameSpec or gem.gemData.name or "")
					for _, gemData in ipairs(compatible) do
						local candName = tostring(gemData.name or "")
						local candFam = gemData.gemFamily
						if candName ~= "" and candName ~= oldName and not otherNames[candName] and (not candFam or not otherFamilies[candFam]) then
							table.insert(list, {
								groupIdx = groupIdx,
								groupLabel = groupLabel,
								gemSlotIdx = gemSlotIdx,
								oldName = oldName,
								gemData = gemData,
							})
						end
					end
				end
			end
		end
	end
	return list
end

local function eval_support_entry(b, entry, calcFunc, baseOut, baseRawHits, weakest, useFull, disabledOut)
	local group = b.skillsTab.socketGroupList[entry.groupIdx]
	local oldGem = copyTable(group.gemList[entry.gemSlotIdx], true)
	local fastOpts = not advisor_state.slow and { nodeAlloc = true, requirementsItems = true } or nil
	local splitMultiFocus = (not advisor_state.slow) and useFull and (#advisor_state.focusSkills >= 2)
	local ok, out, env = pcall(function()
		local inst = group.gemList[entry.gemSlotIdx]
		inst.gemData = entry.gemData
		inst.gemId = entry.gemData.id
		inst.nameSpec = entry.gemData.name
		inst.skillId = entry.gemData.grantedEffectId
		if b.skillsTab.ProcessGemLevel then
			inst.level = b.skillsTab:ProcessGemLevel(entry.gemData)
		else
			inst.level = entry.gemData.naturalMaxLevel or inst.level
		end
		inst.displayEffect = nil
		if not advisor_state.slow and useFull and advisor_state.canSinglePass then
			local single, singleEnv = call_single_pass_full(b, nil)
			if single then return single, singleEnv end
		end
		if splitMultiFocus then
			local defOut, defEnv = call_calc_capture(b, calcFunc, nil, false, fastOpts)
			local fullOpts = { fullDPSOnly = true, nodeAlloc = true, requirementsItems = true, requirementsGems = true }
			local fullOut = calcFunc(nil, true, fullOpts)
			if type(defOut) == "table" and type(fullOut) == "table" then
				defOut.SkillDPS = fullOut.SkillDPS
				defOut.FullDPS = fullOut.FullDPS
				defOut.FullDotDPS = fullOut.FullDotDPS
			end
			return defOut, defEnv
		end
		return call_calc_capture(b, calcFunc, nil, useFull, fastOpts)
	end)
	local legal = true
	if ok and type(out) == "table" then
		local leg = capture_legality(b, out, env, {
			isSupportSwap = true,
			checkWeapons = false,
		})
		if has_new_legality_problem(advisor_state.baseLegality, leg) then
			advisor_state.droppedLegality = advisor_state.droppedLegality + 1
			legal = false
		end
	end
	group.gemList[entry.gemSlotIdx] = oldGem
	if not ok or type(out) ~= "table" or not legal then
		return nil, false
	end
	if disabledOut and same_calc_result(out, disabledOut, useFull) then
		return nil, true
	end
	local dpsPct, ehpPct, maxHit, weakestPct, immLost, immGained, losses = compute_deltas(out, baseOut, baseRawHits, weakest, useFull)
	local assumes, seenAssumes = {}, {}
	gem_assumptions(b, entry.gemData, assumes, seenAssumes)
	gem_assumptions(b, oldGem.gemData, assumes, seenAssumes)
	local cond = #assumes > 0
	if useFull then
		local ownPct, trigAssumes = diff_support_skill_dps(b, group, entry.gemData, baseOut, out, env, metric_dps(baseOut, useFull))
		if #trigAssumes > 0 then
			dpsPct = ownPct
			cond = true
			for _, a in ipairs(trigAssumes) do
				push_unique(assumes, seenAssumes, a)
			end
		end
	end
	local usageAssumes = usage_condition_assumptions(entry.gemData, group)
	if #usageAssumes > 0 then
		cond = true
		for _, a in ipairs(usageAssumes) do
			push_unique(assumes, seenAssumes, a)
		end
	end
	if check_ehp_discontinuity(out, baseOut, ehpPct, maxHit, assumes, seenAssumes) then
		cond = true
	end
	return {
		id = "support:" .. tostring(entry.groupIdx) .. ":" .. tostring(entry.gemSlotIdx) .. ":" .. tostring(entry.gemData.id or entry.gemData.name),
		kind = "supports",
		lineage = entry.gemData.tags and entry.gemData.tags.lineage and true or false,
		title = tostring(entry.gemData.name),
		detail = entry.groupLabel .. " · replaces " .. entry.oldName,
		addNodes = {},
		removeNodes = {},
		points = 0,
		needsPoints = 0,
		slot = entry.groupLabel,
		replaces = entry.oldName,
		dpsPct = dpsPct,
		ehpPct = ehpPct,
		maxHit = maxHit,
		weakestHitPct = weakestPct,
		conditional = cond,
		assumes = assumes,
		measured = true,
		statLosses = losses,
		immunityLost = immLost,
		immunityGained = immGained,
		cost = {},
	}, false
end

local function eval_disabled_support_slot(b, groupIdx, gemSlotIdx, calcFunc, useFull)
	local group = b.skillsTab.socketGroupList[groupIdx]
	local oldGem = group.gemList[gemSlotIdx]
	local oldEnabled = oldGem.enabled
	oldGem.enabled = false
	local ok, out, env = pcall(call_advisor_calc, b, calcFunc, nil, useFull)
	oldGem.enabled = oldEnabled
	if ok and type(out) == "table" then
		local legality = capture_legality(b, out, env, { isSupportSwap = true, checkWeapons = false })
		if not has_new_legality_problem(advisor_state.baseLegality, legality) then return out end
	end
	return nil
end

local function make_section_state()
	return {
		cursorResponses = {},
		expectedCursor = 0,
	}
end

local function passive_section(b)
	local cache = advisor_state.cache
	if not cache.passives then
		local section = make_section_state()
		section.list = build_passive_candidates(b)
		section.emitted = {}
		cache.passives = section
	end
	return cache.passives
end

local function replay_or_check_cursor(st, section, cursor)
	if not st then
		if cursor > 0 then
			error("stale cursor: no cached state for section " .. tostring(section))
		end
		return nil
	end
	local saved = st.cursorResponses and st.cursorResponses[cursor]
	if saved then
		return saved
	end
	if cursor > 0 and cursor ~= st.expectedCursor then
		error("stale cursor: unexpected cursor " .. tostring(cursor) .. " for section " .. tostring(section))
	end
	return nil
end

local function record_cursor_response(st, cursor, rows, nextCursor, done)
	local entry = {
		rows = rows,
		nextCursor = nextCursor,
		done = done,
	}
	st.cursorResponses[cursor] = entry
	if nextCursor ~= nil then
		st.expectedCursor = nextCursor
	end
	return entry
end

local function get_row_memo()
	if not advisor_state.cache.rowMemo then
		advisor_state.cache.rowMemo = { passives = {}, refunds = {} }
	end
	return advisor_state.cache.rowMemo
end

local function eval_passive_cached(b, entry, calcFunc, baseOut, baseRawHits, weakest, useFull)
	if advisor_state.slow then
		return eval_passive_entry(b, entry, calcFunc, baseOut, baseRawHits, weakest, useFull), true
	end
	local memo = get_row_memo().passives
	local key = entry.key
	local cached = memo[key]
	if cached ~= nil then
		return cached ~= false and cached or nil, false
	end
	local row = eval_passive_entry(b, entry, calcFunc, baseOut, baseRawHits, weakest, useFull)
	memo[key] = row ~= nil and row or false
	return row, true
end

local function eval_refund_cached(b, entry, calcFunc, baseOut, baseRawHits, weakest, useFull)
	if advisor_state.slow then
		return eval_refund_entry(b, entry, calcFunc, baseOut, baseRawHits, weakest, useFull), true
	end
	local memo = get_row_memo().refunds
	local key = entry.key
	local cached = memo[key]
	if cached ~= nil then
		return cached ~= false and cached or nil, false
	end
	local row = eval_refund_entry(b, entry, calcFunc, baseOut, baseRawHits, weakest, useFull)
	memo[key] = row ~= nil and row or false
	return row, true
end

local function advice_baseline(b)
	local calcFunc, baseOut, useFull, dpsUnavailable = ensure_calc(b)
	local baseline = make_baseline(baseOut, useFull, dpsUnavailable)
	local rawHits = baseline.rawMaxHits
	baseline.rawMaxHits = nil
	baseline.survivalWeaponSet = woex_effective_weapon_set(b)
	return baseline, calcFunc, baseOut, useFull, rawHits
end

local function advise_section_inner(b, section, cursor, reqToken, budgetMs)
	local startMs = GetTime()
	if not advisor_state.loadedOk or advisor_state.buildToken == "" then
		error("no PoB2 build is loaded")
	end
	if type(reqToken) ~= "string" or reqToken == "" or reqToken ~= advisor_state.buildToken then
		error("stale cursor: build token mismatch")
	end
	local baseline, calcFunc, baseOut, useFull, baseRawHits = advice_baseline(b)
	local dpsUnavailable = baseline.dpsUnavailable
	local weakest = baseline.weakest
	local rows = {}
	local calcs = 0
	local nextCursor = nil
	local done = true
	local sectionNote = advisor_state.sectionNote
	local startDropped = advisor_state.droppedLegality

	if section == "passives" then
		local cache = passive_section(b)
		local replayed = replay_or_check_cursor(cache, section, cursor)
		if replayed then
			rows, nextCursor, done = replayed.rows, replayed.nextCursor, replayed.done
		else
			local idx = cursor + 1
			while idx <= #cache.list do
				local row, didCalc
				if not cache.list[idx].swapOnly then
					row, didCalc = eval_passive_cached(b, cache.list[idx], calcFunc, baseOut, baseRawHits, weakest, useFull)
				end
				if row and not cache.emitted[row.id] then
					cache.emitted[row.id] = true
					table.insert(rows, row)
				end
				if didCalc then
					calcs = calcs + 1
				end
				idx = idx + 1
				if idx <= #cache.list and (GetTime() - startMs) >= budgetMs then
					nextCursor = idx - 1
					done = false
					break
				end
			end
			record_cursor_response(cache, cursor, rows, nextCursor, done)
		end
	elseif section == "refunds" then
		local cache = advisor_state.cache.refunds
		local replayed = replay_or_check_cursor(cache, section, cursor)
		if replayed then
			rows, nextCursor, done = replayed.rows, replayed.nextCursor, replayed.done
		else
			if not cache then
				cache = make_section_state()
				cache.list = build_refund_candidates(b)
				advisor_state.cache.refunds = cache
			end
			local idx = cursor + 1
			while idx <= #cache.list do
				local row, didCalc = eval_refund_cached(b, cache.list[idx], calcFunc, baseOut, baseRawHits, weakest, useFull)
				if row and row.points > 0 then
					table.insert(rows, row)
				end
				if didCalc then
					calcs = calcs + 1
				end
				idx = idx + 1
				if idx <= #cache.list and (GetTime() - startMs) >= budgetMs then
					nextCursor = idx - 1
					done = false
					break
				end
			end
			record_cursor_response(cache, cursor, rows, nextCursor, done)
		end
	elseif section == "swaps" then
		local st = advisor_state.cache.swaps
		local replayed = replay_or_check_cursor(st, section, cursor)
		if replayed then
			rows, nextCursor, done = replayed.rows, replayed.nextCursor, replayed.done
		else
			if not st then
				st = make_section_state()
				st.phase = "refunds"
				st.refundSizes = {}
				st.addEntries = passive_section(b).list
				st.addRows = {}
				st.addEvalEntries = {}
				st.addIdx = 1
				local allRefunds = advisor_state.cache.refunds and advisor_state.cache.refunds.list or build_refund_candidates(b)
				st.refundEntries = {}
				for _, ref in ipairs(allRefunds) do
					if #ref.ids <= MAX_PASSIVE_DIST then
						table.insert(st.refundEntries, ref)
					end
				end
				st.refundRows = {}
				st.refundEvalEntries = {}
				st.refundIdx = 1
				st.pairs = nil
				st.pairIdx = 1
				advisor_state.cache.swaps = st
			end
			while true do
				if st.phase == "adds" then
					if st.addIdx > #st.addEntries then
						st.pairs = build_swap_pairs(b, st.addEvalEntries, st.addRows, st.refundEvalEntries, st.refundRows, weakest)
						st.phase = "pairs"
					else
						local entry = st.addEntries[st.addIdx]
						local row, didCalc
						if st.refundSizes[entry.mode .. ":" .. #entry.ids] then
							row, didCalc = eval_passive_cached(b, entry.estimate or entry, calcFunc, baseOut, baseRawHits, weakest, useFull)
						end
						if row and row.measured and #row.addNodes == #entry.ids then
							table.insert(st.addRows, row)
							table.insert(st.addEvalEntries, entry)
						end
						st.addIdx = st.addIdx + 1
						if didCalc then
							calcs = calcs + 1
						end
						if (GetTime() - startMs) >= budgetMs then
							nextCursor = #st.refundEntries + st.addIdx - 1
							done = false
							break
						end
					end
				elseif st.phase == "refunds" then
					if st.refundIdx > #st.refundEntries then
						st.phase = "adds"
					else
						local entry = st.refundEntries[st.refundIdx]
						local row, didCalc = eval_refund_cached(b, entry, calcFunc, baseOut, baseRawHits, weakest, useFull)
						if row and row.measured and not row.conditional then
							st.refundSizes[entry.mode .. ":" .. #entry.ids] = true
							entry.title = row.title
							table.insert(st.refundRows, row)
							table.insert(st.refundEvalEntries, entry)
						end
						st.refundIdx = st.refundIdx + 1
						if didCalc then
							calcs = calcs + 1
						end
						if (GetTime() - startMs) >= budgetMs then
							nextCursor = st.refundIdx - 1
							done = false
							break
						end
					end
				else
					if st.pairIdx > #st.pairs then
						done = true
						nextCursor = nil
						break
					end
					local p = st.pairs[st.pairIdx]
					local override = {
						addNodes = node_set_from_list(p.addEntry.path),
						removeNodes = node_set_from_list(p.refEntry.depends),
					}
					local out, env = call_advisor_calc(b, calcFunc, override, useFull)
					local leg = capture_legality(b, out, env, { checkWeapons = true })
					if has_new_legality_problem(advisor_state.baseLegality, leg) then
						advisor_state.droppedLegality = advisor_state.droppedLegality + 1
					else
						local dpsPct, ehpPct, maxHit, weakestPct, immLost, immGained, losses = compute_deltas(out, baseOut, baseRawHits, weakest, useFull)
						local measured = is_row_measured(dpsPct, ehpPct, maxHit, immLost, immGained)
						local assumes, seenAssumes = {}, {}
						unset_config_assumptions_for_nodes(b, p.addEntry.path, assumes, seenAssumes)
						unset_config_assumptions_for_nodes(b, p.refEntry.depends, assumes, seenAssumes)
						local cond = check_ehp_discontinuity(out, baseOut, ehpPct, maxHit, assumes, seenAssumes) or #assumes > 0
						local addTitle = tostring(p.addEntry.node.dn or ("Node " .. tostring(p.addEntry.node.id)))
						local refTitle = p.refEntry.title
						local detail = #p.addEntry.ids .. (#p.addEntry.ids == 1 and " pt" or " pts") .. " neutral swap"
						if not measured then
							detail = detail .. " · Not measured"
						end
						local swap = {
							id = "swap:" .. p.key,
							kind = "swaps",
							weaponSet = p.addEntry.mode > 0 and p.addEntry.mode or nil,
							title = (p.addEntry.mode > 0 and "Weapon set " .. p.addEntry.mode .. " · " or "") .. addTitle .. " for " .. refTitle,
							detail = detail,
							addNodes = p.addEntry.ids,
							removeNodes = p.refEntry.ids,
							givesUp = removed_stats(p.refEntry.depends),
							points = #p.addEntry.ids,
							needsPoints = 0,
							dpsPct = dpsPct,
							ehpPct = ehpPct,
							maxHit = maxHit,
							weakestHitPct = weakestPct,
							conditional = cond,
							assumes = assumes,
							measured = measured,
							statLosses = losses,
							immunityLost = immLost,
							immunityGained = immGained,
							cost = {},
						}
						table.insert(rows, measure_options(b, swap, override, weakest, useFull))
					end
					st.pairIdx = st.pairIdx + 1
					calcs = calcs + 1
					if st.pairIdx <= #st.pairs and (GetTime() - startMs) >= budgetMs then
						nextCursor = #st.addEntries + #st.refundEntries + st.pairIdx - 1
						done = false
						break
					end
				end
			end
			record_cursor_response(st, cursor, rows, nextCursor, done)
		end
	elseif section == "anoints" then
		local cache = advisor_state.cache.anoints
		local replayed = replay_or_check_cursor(cache, section, cursor)
		if replayed then
			rows, nextCursor, done = replayed.rows, replayed.nextCursor, replayed.done
			sectionNote = cache and cache.note or nil
		else
			if not cache then
				cache = build_anoint_candidates(b)
				cache.cursorResponses = {}
				cache.expectedCursor = 0
				if cache.currentAnoint and b.spec and b.spec.tree and b.spec.tree.notableMap then
					cache.currentAnointNode = b.spec.tree.notableMap[cache.currentAnoint:lower()]
				end
				advisor_state.cache.anoints = cache
			end
			sectionNote = cache.note or sectionNote
			if cache.baseRaw then
				local canNodeOverride = (not advisor_state.slow)
					and (not advisor_state.hasAllocatedNotableMod)
					and (cache.currentAnoint == nil or cache.currentAnointNode ~= nil)
				local amuletClone = nil
				local amuletAnointLine = nil
				local idx = cursor + 1
				while idx <= #cache.list do
					local entry = cache.list[idx]
					local out, env
					local repItemForLeg = nil
					local usedNodePath = false
					if canNodeOverride and b.spec and b.spec.tree and b.spec.tree.notableMap then
						local nodeObj = b.spec.tree.notableMap[entry.name:lower()]
						if nodeObj and nodeObj.id == entry.nodeId then
							local ov = { addNodes = { [nodeObj] = true } }
							if cache.currentAnointNode then
								ov.removeNodes = { [cache.currentAnointNode] = true, [cache.currentAnointNode.id] = true }
							end
							out, env = call_advisor_calc(b, calcFunc, ov, useFull)
							usedNodePath = true
						end
					end
					if not usedNodePath then
						local okItem, newItem
						if not advisor_state.slow then
							okItem, newItem = pcall(function()
								if not amuletClone then
									amuletClone = new("Item"):Item(cache.baseRaw)
									local listName, lineIdx = find_existing_anoint(amuletClone)
									if listName and lineIdx and type(amuletClone[listName]) == "table" then
										table.remove(amuletClone[listName], lineIdx)
									end
									if not amuletClone.enchantModLines then
										amuletClone.enchantModLines = {}
									end
									amuletAnointLine = { enchant = true, line = "Allocates " .. entry.name }
									table.insert(amuletClone.enchantModLines, 1, amuletAnointLine)
								else
									amuletAnointLine.line = "Allocates " .. entry.name
								end
								amuletClone:BuildAndParseRaw()
								return amuletClone
							end)
						else
							okItem, newItem = pcall(clone_item_with_anoint, cache.baseRaw, entry.name)
						end
						if okItem and newItem then
							repItemForLeg = newItem
							out, env = call_advisor_calc(b, calcFunc, { repSlotName = "Amulet", repItem = newItem }, useFull)
						end
					end
					if out then
						local leg = capture_legality(b, out, env, {
							repSlotName = repItemForLeg and "Amulet" or nil,
							repItem = repItemForLeg,
							checkWeapons = false,
						})
						if has_new_legality_problem(advisor_state.baseLegality, leg) then
							advisor_state.droppedLegality = advisor_state.droppedLegality + 1
						else
							local dpsPct, ehpPct, maxHit, weakestPct, immLost, immGained, losses = compute_deltas(out, baseOut, baseRawHits, weakest, useFull)
							local assumes, seenAssumes = {}, {}
							local nodeObj = b.spec and b.spec.nodes and b.spec.nodes[entry.nodeId]
							if nodeObj then
								unset_config_assumptions_for_nodes(b, { nodeObj, cache.currentAnointNode }, assumes, seenAssumes)
							end
							local cond = check_ehp_discontinuity(out, baseOut, ehpPct, maxHit, assumes, seenAssumes) or #assumes > 0
							local anoint = {
								id = "anoint:" .. tostring(entry.nodeId),
								kind = "anoints",
								itemKey = cache.itemKey,
								title = entry.name,
								detail = table.concat(entry.recipe, " + "),
								addNodes = { entry.nodeId },
								removeNodes = {},
								points = 0,
								needsPoints = 0,
								slot = "Amulet",
								replaces = cache.currentAnoint,
								givesUp = removed_stats({ cache.currentAnointNode }),
								dpsPct = dpsPct,
								ehpPct = ehpPct,
								maxHit = maxHit,
								weakestHitPct = weakestPct,
								conditional = cond,
								assumes = assumes,
								measured = true,
								statLosses = losses,
								immunityLost = immLost,
								immunityGained = immGained,
								cost = entry.cost,
							}
							table.insert(rows, measure_options(b, anoint, env.override, weakest, useFull))
						end
						calcs = calcs + 1
					end
					idx = idx + 1
					if idx <= #cache.list and (GetTime() - startMs) >= budgetMs then
						nextCursor = idx - 1
						done = false
						break
					end
				end
			end
			record_cursor_response(cache, cursor, rows, nextCursor, done)
		end
	elseif section == "runes" then
		local cache = advisor_state.cache.runes
		local replayed = replay_or_check_cursor(cache, section, cursor)
		if replayed then
			rows, nextCursor, done = replayed.rows, replayed.nextCursor, replayed.done
		else
			if not cache then
				cache = make_section_state()
				cache.list = build_rune_candidates(b)
				cache.cloneBySlot = {}
				advisor_state.cache.runes = cache
			end
			local idx = cursor + 1
			while idx <= #cache.list do
				local entry = cache.list[idx]
				local okItem, newItem
				if not advisor_state.slow then
					okItem, newItem = pcall(function()
						local st = cache.cloneBySlot[entry.slotName]
						if not st then
							local item = new("Item"):Item(entry.baseRaw)
							st = {
								item = item,
								origRunes = copyTable(item.runes or {}),
								lastSockIdx = nil,
							}
							cache.cloneBySlot[entry.slotName] = st
						end
						if not st.item.runes then
							st.item.runes = {}
						end
						if st.lastSockIdx and st.lastSockIdx ~= entry.sockIdx then
							st.item.runes[st.lastSockIdx] = st.origRunes[st.lastSockIdx] or "None"
						end
						st.item.runes[entry.sockIdx] = entry.runeName
						st.lastSockIdx = entry.sockIdx
						st.item:UpdateRunes()
						st.item:BuildModList()
						return st.item
					end)
				else
					okItem, newItem = pcall(clone_item_with_rune, entry.baseRaw, entry.sockIdx, entry.runeName)
				end
				if okItem and newItem then
					local out, env = call_advisor_calc(b, calcFunc, { repSlotName = entry.slotName, repItem = newItem }, useFull)
					local leg = capture_legality(b, out, env, {
						repSlotName = entry.slotName,
						repItem = newItem,
						augSlotName = entry.slotName,
						augSockIdx = entry.sockIdx,
						augRuneName = entry.runeName,
						runeReq = entry.runeReq,
						checkWeapons = false,
					})
					if has_new_legality_problem(advisor_state.baseLegality, leg) then
						advisor_state.droppedLegality = advisor_state.droppedLegality + 1
					else
						local dpsPct, ehpPct, maxHit, weakestPct, immLost, immGained, losses = compute_deltas(out, baseOut, baseRawHits, weakest, useFull)
						local assumes, seenAssumes = {}, {}
						for _, lines in ipairs({ entry.originalLines, newItem.runeModLines }) do
							for _, line in ipairs(lines) do scan_mods(b, line.modList, assumes, seenAssumes) end
						end
						local cond = check_ehp_discontinuity(out, baseOut, ehpPct, maxHit, assumes, seenAssumes) or #assumes > 0
						table.insert(rows, {
							id = "rune:" .. entry.slotName .. ":" .. tostring(entry.sockIdx) .. ":" .. entry.runeName,
							kind = "runes",
							itemKey = entry.itemKey,
							title = entry.runeName,
							detail = (entry.weaponSet and "Weapon set " .. entry.weaponSet .. " · " or "") .. entry.slotName .. " #" .. tostring(entry.sockIdx) .. (#entry.runeLines > 0 and (" · " .. table.concat(entry.runeLines, ", ")) or ""),
							addNodes = {},
							removeNodes = {},
							points = 0,
							needsPoints = 0,
							slot = entry.slotName,
							replaces = entry.current ~= "None" and entry.current or nil,
							givesUp = entry.givesUp,
							dpsPct = dpsPct,
							ehpPct = ehpPct,
							maxHit = maxHit,
							weakestHitPct = weakestPct,
							conditional = cond,
							assumes = assumes,
							measured = true,
							statLosses = losses,
							immunityLost = immLost,
							immunityGained = immGained,
							cost = entry.cost,
						})
					end
					calcs = calcs + 1
				end
				idx = idx + 1
				if idx <= #cache.list and (GetTime() - startMs) >= budgetMs then
					nextCursor = idx - 1
					done = false
					break
				end
			end
			record_cursor_response(cache, cursor, rows, nextCursor, done)
		end
	elseif section == "supports" then
		local cache = advisor_state.cache.supports
		local replayed = replay_or_check_cursor(cache, section, cursor)
		if replayed then
			rows, nextCursor, done = replayed.rows, replayed.nextCursor, replayed.done
		else
			if not cache then
				cache = make_section_state()
				cache.list = not dpsUnavailable and build_support_candidates(b) or {}
				if #cache.list == 0 then
					local names = {}
					for _, index in ipairs(advisor_state.focusSkills) do
						table.insert(names, woex_skill_label(b.skillsTab.socketGroupList[index], index))
					end
					sectionNote = (dpsUnavailable and "No measurable damage" or "No replaceable supports") .. " for " .. table.concat(names, ", ") .. "."
				end
				cache.disabledBySlot = {}
				cache.inertCountBySlot = {}
				cache.inertEmitted = {}
				cache.slotMeta = {}
				advisor_state.cache.supports = cache
			end
			local idx = cursor + 1
			while idx <= #cache.list do
				local entry = cache.list[idx]
				local sk = tostring(entry.groupIdx) .. ":" .. tostring(entry.gemSlotIdx)
				if cache.disabledBySlot[sk] == nil then
					local dOut = eval_disabled_support_slot(b, entry.groupIdx, entry.gemSlotIdx, calcFunc, useFull)
					cache.disabledBySlot[sk] = dOut or false
					cache.inertCountBySlot[sk] = 0
					cache.slotMeta[sk] = {
						groupIdx = entry.groupIdx,
						gemSlotIdx = entry.gemSlotIdx,
						groupLabel = entry.groupLabel,
						oldName = entry.oldName,
					}
					calcs = calcs + 1
				end
				local disabledOut = cache.disabledBySlot[sk] ~= false and cache.disabledBySlot[sk] or nil
				local row, isInert = eval_support_entry(b, entry, calcFunc, baseOut, baseRawHits, weakest, useFull, disabledOut)
				if isInert then
					cache.inertCountBySlot[sk] = (cache.inertCountBySlot[sk] or 0) + 1
				elseif row then
					table.insert(rows, row)
				end
				calcs = calcs + 1
				local nextEntry = cache.list[idx + 1]
				local nextSk = nextEntry and (tostring(nextEntry.groupIdx) .. ":" .. tostring(nextEntry.gemSlotIdx)) or nil
				if nextSk ~= sk and (cache.inertCountBySlot[sk] or 0) > 0 and not cache.inertEmitted[sk] and disabledOut then
					cache.inertEmitted[sk] = true
					local m = cache.slotMeta[sk]
					local cnt = cache.inertCountBySlot[sk]
					local assumes, seen = {}, {}
					gem_assumptions(b, b.skillsTab.socketGroupList[m.groupIdx].gemList[m.gemSlotIdx].gemData, assumes, seen)
					local dpsPct, ehpPct, maxHit, weakestPct, immLost, immGained, losses = compute_deltas(disabledOut, baseOut, baseRawHits, weakest, useFull)
					check_ehp_discontinuity(disabledOut, baseOut, ehpPct, maxHit, assumes, seen)
					table.insert(rows, {
						id = "support-remove:" .. sk,
						kind = "supports",
						title = same_calc_result(disabledOut, baseOut, useFull) and m.oldName .. " does nothing here" or "Remove " .. m.oldName,
						detail = m.groupLabel .. " · removing it matches " .. tostring(cnt) .. (cnt == 1 and " gem" or " gems") .. " · PoB2 counts one target",
						addNodes = {},
						removeNodes = {},
						points = 0,
						needsPoints = 0,
						slot = m.groupLabel,
						replaces = m.oldName,
						dpsPct = dpsPct,
						ehpPct = ehpPct,
						maxHit = maxHit,
						weakestHitPct = weakestPct,
						conditional = #assumes > 0,
						assumes = assumes,
						measured = true,
						statLosses = losses,
						immunityLost = immLost,
						immunityGained = immGained,
						cost = {},
					})
				end
				idx = idx + 1
				if idx <= #cache.list and (GetTime() - startMs) >= budgetMs then
					nextCursor = idx - 1
					done = false
					break
				end
			end
			record_cursor_response(cache, cursor, rows, nextCursor, done)
		end
	else
		error("unknown advice section: " .. tostring(section))
	end

	local meta = get_meta(b)
	local focusSet = next(advisor_state.focusSets)
	if focusSet and next(advisor_state.focusSets, focusSet) then
		sectionNote = (sectionNote and sectionNote .. " " or "") .. "Survival uses weapon set " .. baseline.survivalWeaponSet .. "."
	end
	for _, row in ipairs(rows) do
		for i, note in ipairs(row.assumes) do
			if type(note) == "string" then
				row.assumes[i] = advisor_state.cache.assumptions[note] or { kind = "text", text = note }
			end
		end
	end
	return {
		runtimeVersion = tostring((launch and launch.versionNumber) or "?"),
		treeVersion = meta.treeVersion,
		characterLevel = meta.characterLevel,
		passiveDelta = meta.passiveDelta,
		rejectedConditions = meta.rejectedConditions,
		baselineProblems = meta.baselineProblems,
		focusNames = meta.focusNames,
		buildToken = meta.buildToken,
		section = section,
		focusSkills = meta.focusSkills,
		rejectedFocusSkills = meta.rejectedFocusSkills,
		unknownAttributeNodes = meta.unknownAttributeNodes,
		conditions = meta.conditions,
		rows = rows,
		nextCursor = nextCursor,
		done = done,
		baseline = baseline,
		pointsAvailable = meta.pointsAvailable,
		points = meta.points,
		sectionNote = sectionNote,
		droppedLegality = math.max(0, advisor_state.droppedLegality - startDropped),
		calcs = calcs,
		elapsedMs = math.max(0, math.floor(GetTime() - startMs)),
	}
end

local function advise_section(b, section, cursor, reqToken, budgetMs)
	if not advisor_state.loadedOk or advisor_state.buildToken == "" then
		error("no PoB2 build is loaded")
	end
	if type(reqToken) ~= "string" or reqToken == "" or reqToken ~= advisor_state.buildToken then
		error("stale cursor: build token mismatch")
	end
	ensure_advisor_focus(b)
	if advisor_state.adviceMode then return advise_section_inner(b, section, cursor, reqToken, budgetMs) end
	return with_focus_flags(b, advisor_state.focusSkills, function()
		return advise_section_inner(b, section, cursor, reqToken, budgetMs)
	end)
end

_G.__woex_advisor = {
	apply_load_options = apply_load_options,
	preserve_passive_routes = function(b)
		if advisor_state.adviceMode then passive_section(b) end
	end,
	get_meta = function(b)
		local baseline
		if advisor_state.adviceMode then baseline = advice_baseline(b) end
		local meta = get_meta(b)
		meta.baseline = baseline
		return meta
	end,
	focus_names = function() return advisor_state.focusNames end,
	snapshot_full_dps_flags = snapshot_full_dps_flags,
	restore_full_dps_flags = restore_full_dps_flags,
	reset_cache = reset_cache,
	begin_load = begin_load,
	mark_loaded = mark_loaded,
}

function __woex_advise(reqJson)
	local req, _, decErr = dkjson.decode(reqJson)
	if not req or decErr then
		return { ok = false, error = "invalid advise request JSON: " .. tostring(decErr) }
	end
	if not advisor_state.loadedOk or advisor_state.buildToken == "" then
		return { ok = false, error = "no PoB2 build is loaded" }
	end
	local b = launch and launch.main and launch.main.modes and launch.main.modes["BUILD"]
	if not b or not b.calcsTab or not b.spec then
		return { ok = false, error = "no PoB2 build is loaded" }
	end
	local section = tostring(req.section or "")
	local cursor = math.max(0, math.floor(tonumber(req.cursor) or 0))
	local reqToken = req.buildToken
	local ok, result = pcall(advise_section, b, section, cursor, reqToken, req.interactive and INTERACTIVE_MS or BATCH_MS)
	if not ok then
		return { ok = false, error = tostring(result) }
	end
	return { ok = true, advice = result }
end
