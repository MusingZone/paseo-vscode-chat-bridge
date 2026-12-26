import { Icon } from "@getpaseo/plugin/client/ui";
import { View } from "react-native";

export function KeyboardDismissIcon({ color, size = 18 }: { color: string; size?: number }) {
  const cueSize = Math.max(9, Math.round(size * 0.56));
  return (
    <View
      style={{
        width: Math.round(size * 1.08),
        height: size,
        alignItems: "flex-start",
        justifyContent: "flex-start",
      }}
    >
      <Icon name="Keyboard" size={size} color={color} />
      <View
        style={{
          position: "absolute",
          right: -1,
          bottom: -Math.max(2, Math.round(size * 0.14)),
        }}
      >
        <Icon name="ChevronDown" size={cueSize} color={color} />
      </View>
    </View>
  );
}
