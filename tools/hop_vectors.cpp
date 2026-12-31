// Prints what the hopping firmware makes of each plan, as JSON. Built and run by build_hop_vectors.mjs,
// which writes from_firmware.h with the pieces that aren't in a header of their own.
// Reads one job a line: "plan <text>", "hops <text>" or "airtime <text>".
#include <helpers/HopSchedule.h>
#include <iostream>
#include <string>

struct DR { struct { uint8_t spreadingFactor; float bandwidth; uint8_t codingRate; } lora; };
struct PC { struct { bool implicitHeader, crcEnabled, ldrOptimize; uint16_t preambleLength; } lora; };
#include "from_firmware.h"   // preambleLengthForSF(), libraryAirtimeUs(), TOO_SLOW

// The radio's settings while it hops: explicit header, CRC on, low data rate mode from 16 ms a symbol
static uint32_t airtimeMs(const HopPlan& p, int bytes) {
  DR dr; dr.lora = { p.sf, p.bw_hz / 1000.0f, p.cr };
  PC pc; pc.lora = { false, true, float(uint32_t(1) << p.sf) / dr.lora.bandwidth >= 16.0f, preambleLengthForSF(p.sf) };
  return libraryAirtimeUs(dr, pc, bytes) / 1000 + 1;     // exactAirtimeFor()
}

static std::string quoted(const std::string& s) {
  std::string out = "\"";
  for (char c : s) { if (c == '"' || c == '\\') out += '\\'; out += c; }
  return out + "\"";
}
static std::string orNull(const char* s) { return s ? quoted(s) : "null"; }

// Longest packet the FCC switch lets out. 0 if none.
static int largest(const HopPlan& p) {
  HopSchedule s; s.start(p, HOP_LEADER, 0); s.setFccRules(true);
  int n = 255;
  while (n > 0 && !s.canEverSend(airtimeMs(p, n))) n--;
  return n;
}

int main() {
  std::string line, sep = "\n";
  std::cout << "[";
  while (std::getline(std::cin, line)) {
    std::string kind = line.substr(0, line.find(' ')), input = line.substr(kind.size() + 1);
    std::cout << sep << "{\"kind\":" << quoted(kind) << ",\"input\":" << quoted(input);
    sep = ",\n";
    HopPlan p;
    const char* problem = p.parse(input.c_str()) ? p.problem() : "can't be read";
    std::cout << ",\"problem\":" << orNull(problem);
    if (problem) { std::cout << "}"; continue; }
    char text[80];
    p.format(text, sizeof(text));
    std::cout << ",\"text\":" << quoted(text);
    HopSchedule s; s.start(p, HOP_LEADER, 0);
    if (kind == "plan") {
      s.setFccRules(true);
      const char* fcc = p.fccProblem();
      if (!fcc && !s.canEverSend(airtimeMs(p, HOP_BEACON_LEN))) fcc = TOO_SLOW;
      std::cout << ",\"widthHz\":" << p.widthHz() << ",\"maxShiftKhz\":" << p.maxShiftKhz() << ",\"minSpacingHz\":" << p.minSpacingHz()
                << ",\"bwHz\":" << p.bw_hz << ",\"fcc\":" << orNull(fcc);
    } else if (kind == "hops") {
      std::cout << ",\"hz\":[";
      for (int i = 0; i < p.count; i++) std::cout << (i ? "," : "") << s.channelHz(i);
      std::cout << "],\"slots\":[";
      for (int i = 0; i < p.count; i++) {       // a leader with something to send visits every slot's channel
        uint32_t t = i * HOP_SLOT_MS + 1;
        s.update(t, false); s.canSend(t, 1); s.update(t, false);
        std::cout << (i ? "," : "") << s.frequencyHz();
      }
      std::cout << "]";
    } else {
      std::cout << ",\"ms\":{";
      const int sizes[] = { 1, 19, 50, 100, 184, 255 };
      for (int n : sizes) std::cout << (n > 1 ? "," : "") << "\"" << n << "\":" << airtimeMs(p, n);
      std::cout << "},\"largest\":" << largest(p);
    }
    std::cout << "}";
  }
  std::cout << "\n]\n";
}
