import { memo } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { Icon, Slider } from '@core/ui';
import { colors } from '@core/theme';
import { updateARAppearance, type ARAnchorType, type ARSession } from '@modules/camera/ar';

interface Props {
  arSession: ARSession;
  onSessionChange: (session: ARSession) => void;
  selectedAnchorId: string | null;
  onAnchorSelect: (id: string | null) => void;
  arScaleDraft: { id: string; v: number } | null;
  onScaleDraftChange: (draft: { id: string; v: number } | null) => void;
  tool: { type: ARAnchorType; text: string };
  onToolChange: (tool: { type: ARAnchorType; text: string }) => void;
  /** Places the chosen object at the picture centre (where the reticle is). */
  onPlaceCentre: () => void;
  moving: boolean;
  onMovingChange: (moving: boolean) => void;
}

const TYPES: { type: ARAnchorType; label: string }[] = [
  { type: 'circle', label: 'Círculo' },
  { type: 'square', label: 'Quadrado' },
  { type: 'triangle', label: 'Triângulo' },
  { type: 'text', label: 'Texto' },
];

const ARControlPanel = memo(function ARControlPanel({
  arSession,
  onSessionChange,
  selectedAnchorId,
  onAnchorSelect,
  arScaleDraft,
  onScaleDraftChange,
  tool,
  onToolChange,
  onPlaceCentre,
  moving,
  onMovingChange,
}: Props) {
  const handleScaleComplete = (v: number) => {
    onScaleDraftChange(null);
    const anchor = arSession.anchors.find((a) => a.id === selectedAnchorId);
    if (!anchor) return;
    const updated = updateARAppearance(anchor, v / 100, anchor.rotation, anchor.color);
    onSessionChange({
      ...arSession,
      anchors: arSession.anchors.map((a) => (a.id === selectedAnchorId ? updated : a)),
    });
  };

  const handleDeleteAnchor = () => {
    const idx = arSession.anchors.findIndex((a) => a.id === selectedAnchorId);
    if (idx >= 0) {
      onSessionChange({
        ...arSession,
        anchors: arSession.anchors.filter((_, i) => i !== idx),
      });
      onAnchorSelect(null);
      onMovingChange(false);
    }
  };

  return (
    <View style={styles.arControlPanel}>
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          paddingHorizontal: 12,
          paddingVertical: 8,
        }}
      >
        <Text style={{ color: colors.texto, fontSize: 12, fontWeight: '600' }}>
          📍 {arSession.anchors.length} âncoras
        </Text>
        <Pressable
          onPress={onPlaceCentre}
          accessibilityLabel="Colocar no centro"
          style={{ paddingHorizontal: 8 }}
        >
          <Icon name="plus" size={20} color={colors.acento} />
        </Pressable>
      </View>

      <View style={styles.typeRow}>
        {TYPES.map((o) => (
          <Pressable
            key={o.type}
            onPress={() => onToolChange({ ...tool, type: o.type })}
            style={[styles.chip, tool.type === o.type && styles.chipOn]}
          >
            <Text style={styles.chipText}>{o.label}</Text>
          </Pressable>
        ))}
      </View>
      {tool.type === 'text' && (
        <TextInput
          value={tool.text}
          onChangeText={(text) => onToolChange({ ...tool, text })}
          placeholder="Texto"
          placeholderTextColor={colors.texto}
          maxLength={40}
          style={styles.input}
        />
      )}
      <Text style={styles.help}>
        {moving ? 'Toque no ponto para onde mover a âncora' : 'Toque na cena para colocar'}
      </Text>

      {selectedAnchorId && arSession.anchors.find((a) => a.id === selectedAnchorId) && (
        <View style={{ gap: 8, paddingHorizontal: 12, paddingBottom: 8 }}>
          <Slider
            label="Escala"
            value={
              arScaleDraft?.id === selectedAnchorId
                ? arScaleDraft.v
                : (arSession.anchors.find((a) => a.id === selectedAnchorId)?.scale ?? 1) * 100
            }
            min={50}
            max={200}
            unit="%"
            onChange={(v: number) => onScaleDraftChange({ id: selectedAnchorId, v })}
            onSlidingComplete={handleScaleComplete}
            labelWidth={50}
          />
          <Pressable
            onPress={() => onMovingChange(!moving)}
            style={[styles.chip, moving && styles.chipOn, { alignItems: 'center' }]}
          >
            <Text style={styles.chipText}>{moving ? 'Cancelar mover' : 'Mover âncora'}</Text>
          </Pressable>
          <Pressable
            onPress={handleDeleteAnchor}
            style={{
              paddingVertical: 8,
              paddingHorizontal: 12,
              backgroundColor: colors.perigo,
              borderRadius: 4,
              alignItems: 'center',
            }}
          >
            <Text style={{ color: colors.branco, fontSize: 12, fontWeight: '600' }}>
              Remover Âncora
            </Text>
          </Pressable>
        </View>
      )}
    </View>
  );
});

const styles = StyleSheet.create({
  typeRow: { flexDirection: 'row', gap: 6, paddingHorizontal: 12, paddingBottom: 6 },
  chip: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 4,
    borderWidth: 1,
    borderColor: colors.linha,
  },
  chipOn: { borderColor: colors.acento, backgroundColor: 'rgba(58,143,222,0.2)' },
  chipText: { color: colors.texto, fontSize: 12 },
  input: {
    marginHorizontal: 12,
    marginBottom: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
    color: colors.branco,
    borderWidth: 1,
    borderColor: colors.linha,
    borderRadius: 4,
  },
  help: { color: colors.texto, fontSize: 11, paddingHorizontal: 12, paddingBottom: 6 },
  arControlPanel: {
    backgroundColor: 'rgba(0,0,0,0.95)',
    borderTopWidth: 1,
    borderTopColor: colors.linha,
  },
});

export default ARControlPanel;
