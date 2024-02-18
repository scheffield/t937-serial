local proto = Proto("t937", "T-937/M Serial Control")

local FUN_TABLE = {
	[0x01] = "REQUEST_CONN",
	[0xf1] = "CONFIRM_CONN",
	[0x02] = "TEMP_STATUS",
	[0x08] = "SET_HEATER",
	[0x0d] = "SET_EXTRACTOR",
}

local checksumError = ProtoExpert.new(
  "t937.checksum", "T937 Checksum",
  expert.group.CHECKSUM, expert.severity.ERROR)

proto.experts = {
  checksumError,
}

local addr_F = ProtoField.uint16("t937.address", "Address", base.HEX)
local fun_F = ProtoField.uint8("t937.function", "Function", base.HEX, FUN_TABLE)
local len_F = ProtoField.uint8("t937.length", "Data Length", base.HEX)
local checksum_F = ProtoField.uint16("t937.checksum", "Message Checksum", base.HEX)

local data_F = ProtoField.bytes("t937.data", "Data")

proto.fields = {
  addr_F,
  fun_F,
  len_F,
	data_F,
  checksum_F,
}

local function try_dissect(bytes, pinfo, tree)
	-- minimum len is header + checksum
	if bytes:len() < 4 + 2 then return end

	local raw_len = bytes:uint(3, 1)
	if bytes:len() < 4 + raw_len + 2 then return end

	print("got frame")
	local buffer = bytes:subset(0, 4+raw_len+2):tvb("T-937 Frame")
	local address = buffer(0, 2)
	local fun = buffer(2, 1)
	local len = buffer(3, 1)
	local data = buffer(4, raw_len)
	local checksum = buffer(4+raw_len, 2)

	local sum = 0
	for i=0,4+raw_len-1 do
		sum = sum + buffer(i, 1):uint()
	end

	pinfo.cols.info:set("T937 " .. FUN_TABLE[fun:uint()] or "")
	pinfo.cols.dst:clear_fence()
	pinfo.cols.dst:set(address:bytes():tohex())

	local sub = tree:add(proto, buffer())
	sub:add(addr_F, address)
	sub:add(fun_F, fun)
	sub:add(len_F, len)
	sub:add(data_F, data)

	local cs = sub:add(checksum_F, checksum)
	if sum ~= checksum:uint() then
  	cs:add_proto_expert_info(checksumError, string.format(
    	"expected 0x%04x, got 0x%04x", checksum:uint(), sum
    ))
	end

  return buffer:len()
end

local state

function proto.init()
  state = {
    rest = {
      [P2P_DIR_SENT] = ByteArray.new(),
      [P2P_DIR_RECV] = ByteArray.new(),
    },
    buffers = {},
    last_number = -1,
  }
end

function proto.dissector(_buf, pinfo, tree)
  local buffers = state.buffers[pinfo.number]
  if buffers then
    for _,buffer in ipairs(buffers) do
      try_dissect(buffer, pinfo, tree)
    end
    return true
  elseif state.last_number >= pinfo.number then
    error("dissection order not increasing")
  end

  local rest = state.rest[pinfo.p2p_dir]
  rest:append(_buf:bytes())
  buffers = {}

  while rest:len() > 0 do
    local len = try_dissect(rest, pinfo, tree)
    if not len then break end

    table.insert(buffers, rest:subset(0, len))

    if len == rest:len() then
      rest = ByteArray.new()
      break
    end

    rest = rest:subset(len, rest:len() - len)
  end

  state.rest[pinfo.p2p_dir] = rest
  state.buffers[pinfo.number] = buffers
  state.last_number = pinfo.number
  return true
end

pcall(proto.register_heuristic, proto, "ch340.serial_data", proto.dissector)
pcall(proto.register_heuristic, proto, "pl2303.serial_data", proto.dissector)
DissectorTable.get("rtacser.data"):add_for_decode_as(proto)
