## Default Permission

Libera toda a superficie do plugin de playback. E um plugin interno do app
(nenhum conteudo remoto tem acesso ao webview), entao nao ha ganho em fatiar
os commands em permissoes separadas.

#### This default permission set includes the following:

- `allow-initialize`
- `allow-set-queue`
- `allow-play`
- `allow-pause`
- `allow-seek-to`
- `allow-next`
- `allow-previous`
- `allow-skip-to-index`
- `allow-get-state`
- `allow-get-queue`
- `allow-add-items`
- `allow-truncate-queue`
- `allow-shuffle-upcoming`
- `allow-set-repeat-mode`
- `allow-drain-events`
- `allow-ack-events`
- `allow-set-like`
- `allow-widget-set-liked`
- `allow-widget-take-pending`
- `allow-register-listener`
- `allow-remove-listener`
- `allow-updater-check`
- `allow-updater-install`

## Permission Table

<table>
<tr>
<th>Identifier</th>
<th>Description</th>
</tr>


<tr>
<td>

`rustify-audio:allow-ack-events`

</td>
<td>

Enables the ack_events command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:deny-ack-events`

</td>
<td>

Denies the ack_events command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:allow-add-items`

</td>
<td>

Enables the add_items command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:deny-add-items`

</td>
<td>

Denies the add_items command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:allow-drain-events`

</td>
<td>

Enables the drain_events command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:deny-drain-events`

</td>
<td>

Denies the drain_events command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:allow-get-queue`

</td>
<td>

Enables the get_queue command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:deny-get-queue`

</td>
<td>

Denies the get_queue command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:allow-get-state`

</td>
<td>

Enables the get_state command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:deny-get-state`

</td>
<td>

Denies the get_state command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:allow-initialize`

</td>
<td>

Enables the initialize command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:deny-initialize`

</td>
<td>

Denies the initialize command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:allow-next`

</td>
<td>

Enables the next command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:deny-next`

</td>
<td>

Denies the next command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:allow-pause`

</td>
<td>

Enables the pause command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:deny-pause`

</td>
<td>

Denies the pause command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:allow-play`

</td>
<td>

Enables the play command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:deny-play`

</td>
<td>

Denies the play command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:allow-previous`

</td>
<td>

Enables the previous command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:deny-previous`

</td>
<td>

Denies the previous command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:allow-register-listener`

</td>
<td>

Enables the register_listener command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:deny-register-listener`

</td>
<td>

Denies the register_listener command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:allow-remove-listener`

</td>
<td>

Enables the remove_listener command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:deny-remove-listener`

</td>
<td>

Denies the remove_listener command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:allow-seek-to`

</td>
<td>

Enables the seek_to command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:deny-seek-to`

</td>
<td>

Denies the seek_to command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:allow-set-like`

</td>
<td>

Enables the set_like command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:deny-set-like`

</td>
<td>

Denies the set_like command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:allow-set-queue`

</td>
<td>

Enables the set_queue command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:deny-set-queue`

</td>
<td>

Denies the set_queue command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:allow-set-repeat-mode`

</td>
<td>

Enables the set_repeat_mode command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:deny-set-repeat-mode`

</td>
<td>

Denies the set_repeat_mode command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:allow-shuffle-upcoming`

</td>
<td>

Enables the shuffle_upcoming command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:deny-shuffle-upcoming`

</td>
<td>

Denies the shuffle_upcoming command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:allow-skip-to-index`

</td>
<td>

Enables the skip_to_index command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:deny-skip-to-index`

</td>
<td>

Denies the skip_to_index command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:allow-truncate-queue`

</td>
<td>

Enables the truncate_queue command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:deny-truncate-queue`

</td>
<td>

Denies the truncate_queue command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:allow-updater-check`

</td>
<td>

Enables the updater_check command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:deny-updater-check`

</td>
<td>

Denies the updater_check command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:allow-updater-install`

</td>
<td>

Enables the updater_install command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:deny-updater-install`

</td>
<td>

Denies the updater_install command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:allow-widget-set-liked`

</td>
<td>

Enables the widget_set_liked command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:deny-widget-set-liked`

</td>
<td>

Denies the widget_set_liked command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:allow-widget-take-pending`

</td>
<td>

Enables the widget_take_pending command without any pre-configured scope.

</td>
</tr>

<tr>
<td>

`rustify-audio:deny-widget-take-pending`

</td>
<td>

Denies the widget_take_pending command without any pre-configured scope.

</td>
</tr>
</table>
