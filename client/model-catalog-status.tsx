import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { MobileDensity } from "../shared/contracts";
import { MIN_TOUCH_TARGET } from "./styles";
import { useBridgeTranslation } from "./i18n";

export function ModelCatalogDisclosure({
  density,
  theme,
  compactLabel,
  details,
  warning,
  testID,
}: {
  density: MobileDensity;
  theme: PluginTheme;
  compactLabel: string;
  details: string | null;
  warning?: string | null;
  testID: string;
}) {
  const { t } = useBridgeTranslation();
  const [expanded, setExpanded] = useState(false);
  if (density === "conservative") return null;
  const fullDetails = [details, warning].filter(Boolean).join(" ");
  const iconOnly = density === "compact";
  return (
    <View style={{ flexShrink: 0 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("modelCatalog.detailsLabel")}
        accessibilityState={{ expanded }}
        testID={testID}
        style={[
          {
            minWidth: MIN_TOUCH_TARGET,
            minHeight: MIN_TOUCH_TARGET,
            paddingHorizontal: iconOnly ? 0 : 9,
            borderRadius: 9,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: 6,
          },
          iconOnly ? { width: MIN_TOUCH_TARGET } : null,
        ]}
        onPress={() => setExpanded((value) => !value)}
      >
        {!iconOnly ? (
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 11,
              fontWeight: "600",
            }}
            numberOfLines={1}
          >
            {compactLabel}
          </Text>
        ) : null}
        <Icon
          name="Info"
          size={15}
          color={warning ? theme.colors.statusWarning : theme.colors.accent}
        />
      </Pressable>
      {expanded && fullDetails ? (
        <Modal
          open
          title={t("modelCatalog.detailsLabel")}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setExpanded(false);
          }}
        >
          <Modal.Content>
            <View
              testID={`${testID}-details`}
              style={{
                paddingHorizontal: 4,
                paddingVertical: 2,
              }}
            >
              <Text
                style={{
                  color: warning ? theme.colors.statusWarning : theme.colors.foreground,
                  fontSize: 13,
                  lineHeight: 19,
                }}
              >
                {fullDetails}
              </Text>
            </View>
          </Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}
